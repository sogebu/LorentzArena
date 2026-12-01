import Peer, { type DataConnection, type PeerOptions } from "peerjs";
import type { ConnectionStatus } from "../types";
import { logConnectionEvent } from "./connectionLog";

/**
 * A tiny wrapper around PeerJS data connections.
 *
 * English:
 *   - PeerJS gives us WebRTC DataChannels + signaling via a PeerServer.
 *   - This class keeps track of connections, fans out messages, and exposes
 *     simple callbacks for React.
 *
 * 日本語:
 *   - PeerJS を使って WebRTC のデータチャネル + PeerServer によるシグナリングを行います。
 *   - このクラスは接続管理とメッセージ配送を薄くラップし、React から扱いやすくします。
 */

/**
 * シグナリング (PeerServer との線) の状態。 **線が開いているかどうかだけ**を表す。
 *
 * - `error` は PeerJS が致命的と扱う error (= Peer が閉じる / 切断される種類) だけ。
 *   接続しようとした相手が居ない (`peer-unavailable`) のような致命的でない知らせは
 *   状態を変えない (下の `isFatalPeerError`)。
 */
export type PeerServerStatus =
  | { status: "connecting" }
  | { status: "open"; id: string }
  | { status: "disconnected" }
  | { status: "error"; type?: string; message: string };

/**
 * PeerJS が error を出しても Peer を閉じない種類 (v1.5.5 の `emitError` だけの経路)。
 *
 * - `peer-unavailable`: 接続先の peer が PeerServer に居ない。 シグナリングは開いたまま。
 * - `webrtc`: 個別の RTCPeerConnection の失敗。 シグナリングは開いたまま。
 * - `disconnected`: 切断中に `connect()` を呼んだ。 状態は既に `disconnected`。
 * - `network`: 「Lost connection to server.」。 直後に必ず `disconnected` event が来るので、
 *   状態はそちらで決まる。
 *
 * これらを「シグナリングのエラー」 と数えると、 開通の知らせは二度と来ないので状態が
 * エラーのまま戻らなくなる (2026-12 の「ネットワーク接続が失われました」 誤報の一因)。
 */
const NON_FATAL_PEER_ERROR_TYPES: ReadonlySet<string> = new Set([
  "peer-unavailable",
  "webrtc",
  "disconnected",
  "network",
]);

/** 試し直しても直らない種類 (設定・環境の誤り)。 自動の再接続を止める。 */
const PERMANENT_PEER_ERROR_TYPES: ReadonlySet<string> = new Set([
  "browser-incompatible",
  "invalid-id",
  "invalid-key",
  "ssl-unavailable",
]);

export const isFatalPeerError = (type: string | undefined): boolean =>
  !NON_FATAL_PEER_ERROR_TYPES.has(type ?? "");

/**
 * PeerJS の `peer-unavailable` error message から peerId を抽出する pure helper。
 *
 * PeerJS v1.x の error.message format は `"Could not connect to peer ${peerId}"`
 * (LorentzArena は v1.5.5 を使用、 package.json 参照)。 LorentzArena の peerId は
 * `Math.random().toString(36).substring(2, 11)` 由来で alphanumeric (= 0-9, a-z) +
 * 一部 helper ID で `-` を含む可能性があるため `[a-z0-9_-]+` で抽出。
 *
 * **caller**: `PeerManager` の error handler で peer-unavailable 検知時に peerId を
 * 抽出し、 `onPeerUnavailable(cb)` callback で expose。 思想 doc:
 * `design/network-recovery.md` 軸 2 (signaling layer 独立 fault detector)。
 *
 * **format 変動 risk**: PeerJS のバージョン更新で error message format が変わると
 * 抽出 fail (= null 返却で silent skip)。 test で format 固定化、 PeerJS major
 * version 更新時は test failure で気付ける。
 */
export function extractPeerIdFromError(message: string): string | null {
  const m = /Could not connect to peer ([a-z0-9_-]+)/i.exec(message);
  return m ? m[1] : null;
}

/**
 * PeerManager が PeerJS の `Peer` に求める面 (test では fake を差し込む)。
 */
export interface PeerLike {
  readonly destroyed: boolean;
  readonly disconnected: boolean;
  readonly options: PeerOptions;
  on(event: string, cb: (...args: never[]) => void): unknown;
  connect(id: string, options?: unknown): DataConnection | undefined;
  reconnect(): void;
  disconnect(): void;
  destroy(): void;
}

export type PeerFactory = (id: string, options: PeerOptions) => PeerLike;

export interface PeerManagerOptions {
  /**
   * シグナリングが切れたら、 間隔を空けて自分で繋ぎ直す (下の「自動の再接続」)。
   * 使い捨ての probe では付けない。
   */
  autoReconnect?: boolean;
  /**
   * `unavailable-id` (その ID は別の client が持っている) でも繋ぎ直しを続けるか。
   * - ゲーム用の ID (乱数): true。 サーバーに自分の古い登録が残っているだけなので、
   *   それが期限切れになれば取れる。
   * - 部屋の入口 (`la-{room}`): false。 別のホストが入口を取ったという意味なので、
   *   取り返しに行かず呼び出し側に任せる。
   */
  retryIdTaken?: boolean;
  /** 接続の記録に出す名前 ("game" / "beacon" / "probe")。 */
  label?: string;
  /** test 用: PeerJS の代わりを差し込む。 */
  createPeer?: PeerFactory;
}

// --- 自動の再接続の間隔 ---
/** n 回目の試行までの待ち。 最初は 5 秒 (従来どおり)、 以後 10 → 20 → 30 秒で頭打ち。 */
export const RECONNECT_DELAYS_MS = [5000, 10000, 20000, 30000];
/** 1 回の試行 (WebSocket の接続) を、 応答が無いまま待つ上限。 過ぎたら捨てて次へ。 */
export const RECONNECT_ATTEMPT_TIMEOUT_MS = 8000;
/**
 * 繋ぎ直しの後、 WebSocket が開いているのに開通の知らせ (OPEN) が来ない状態が
 * これだけ続いたら、 通じていると見なす (下の「開通の知らせが来ない繋ぎ直し」)。
 */
export const RECONNECT_PRESUME_OPEN_MS = 1500;
const ATTEMPT_POLL_MS = 250;

/**
 * PeerJS の内部の WebSocket の readyState (0 接続中 / 1 開 / 2,3 閉)。
 * `Peer.socket` は公開、 その中の `_socket` は非公開 (v1.5.5)。 読めなければ undefined。
 */
const socketReadyState = (peer: PeerLike): number | undefined => {
  try {
    const sock = (peer as unknown as { socket?: { _socket?: { readyState?: unknown } } })
      .socket?._socket;
    return typeof sock?.readyState === "number" ? sock.readyState : undefined;
  } catch {
    return undefined;
  }
};

export class PeerManager<T> {
  private readonly localId: string;
  private readonly peerOptions?: PeerOptions;
  private readonly label: string;
  private readonly createPeerImpl: PeerFactory;
  private peer: PeerLike;
  /** `this.peer` を作り直すたびに増える。 古い Peer の遅れた event を捨てるため。 */
  private peerGen = 0;
  private conns = new Map<string, DataConnection>();

  private messageCallbacks: Map<string, (id: string, msg: T) => void> =
    new Map();
  private connectionChangeCallback?: (connections: ConnectionStatus[]) => void;

  private peerStatus: PeerServerStatus = { status: "connecting" };
  private peerStatusCallback?: (status: PeerServerStatus) => void;

  // Bug 11 候補 (a) signaling layer signal: PeerJS の peer-unavailable error から
  // 抽出した peerId を caller に通知する callback。 sleep-wake / migration race で
  // WebRTC layer の dc.close より早い signal になるため、 markStale を即時 trigger
  // する経路として採用。 思想 doc: design/network-recovery.md 軸 2 (3 layer 独立
  // fault detector)。
  private peerUnavailableCallback?: (peerId: string) => void;

  // Beacon holder / peer role flags (Stage F naming).
  // "beacon holder" = 旧 "host"。PeerJS ビーコン ID (la-{roomName}) の
  // 所有者で、relay hub として機能する。authority は既に分散済み
  // (Stage A〜E 完了)、ここでの role は「誰が relay を担当するか」のみ。
  private isBeaconHolder = false;
  private beaconHolderId?: string;

  // --- 自動の再接続 (design/network-recovery.md 軸 10) ---
  private autoReconnect: boolean;
  private readonly retryIdTaken: boolean;
  private destroyedByOwner = false;
  /** 今の Peer がサーバーに一度でも登録された (= 開通の知らせを受けた) か。 */
  private registeredOnce = false;
  /** 次の試行までの待ち。 */
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  /** 進行中の試行の見張り。 */
  private attemptTimer?: ReturnType<typeof setInterval>;
  private reconnectFailures = 0;

  constructor(id: string, options?: PeerOptions, managerOptions?: PeerManagerOptions) {
    this.localId = id;
    this.peerOptions = options;
    this.label = managerOptions?.label ?? "peer";
    this.autoReconnect = managerOptions?.autoReconnect ?? false;
    this.retryIdTaken = managerOptions?.retryIdTaken ?? false;
    this.createPeerImpl =
      managerOptions?.createPeer ??
      ((peerId, peerOptions) =>
        new Peer(peerId, { ...peerOptions }) as unknown as PeerLike);

    // NOTE:
    // - `open` is emitted when the connection to the PeerServer (signaling) is established.
    // - Actual peer-to-peer data still goes through WebRTC ICE and may fail on restrictive networks.
    this.peer = this.createPeer();
  }

  private log(kind: string, detail = "") {
    logConnectionEvent(`${this.label}:${kind}`, detail);
  }

  private setStatus(status: PeerServerStatus) {
    this.peerStatus = status;
    this.log(
      `signaling=${status.status}`,
      status.status === "error" ? `${status.type ?? ""} ${status.message}` : "",
    );
    this.peerStatusCallback?.(this.peerStatus);
  }

  /**
   * 新 Peer instance を作成 + 必要な listener を attach する private 経路。
   * `constructor` と再接続 (= signaling 死亡時の再構築) の両方から呼ぶ。
   */
  private createPeer(): PeerLike {
    const gen = ++this.peerGen;
    this.registeredOnce = false;
    const peer = this.createPeerImpl(this.localId, this.peerOptions ?? {});
    const current = () => gen === this.peerGen;

    peer.on("open", (peerId: string) => {
      if (!current()) return;
      this.registeredOnce = true;
      this.reconnectFailures = 0;
      this.stopAttemptWatch();
      this.setStatus({ status: "open", id: peerId });
    });

    peer.on("disconnected", () => {
      if (!current()) return;
      this.stopAttemptWatch();
      // 試し直しても直らない error (設定の誤り等) の後は、 その error を表示に残す。
      if (
        !(
          this.peerStatus.status === "error" &&
          PERMANENT_PEER_ERROR_TYPES.has(this.peerStatus.type ?? "")
        )
      ) {
        this.setStatus({ status: "disconnected" });
      }
      this.scheduleReconnect();
    });

    peer.on("error", (err: unknown) => {
      if (!current()) return;
      // PeerJS throws PeerError with `.type`, but keep this defensive.
      const e = err as { type?: string; message?: string };
      const message = e.message ?? String(err);
      this.log("error", `${e.type ?? ""} ${message}`);

      // unavailable-id is expected in auto-connect flow (room discovery).
      // Only log actual errors (websocket blocked, ICE failed, etc.)
      if (e.type !== "unavailable-id") {
        // eslint-disable-next-line no-console
        console.error("[PeerManager] Peer error", err);
      }

      if (isFatalPeerError(e.type)) {
        if (PERMANENT_PEER_ERROR_TYPES.has(e.type ?? "")) {
          this.autoReconnect = false;
        }
        if (e.type === "unavailable-id" && !this.retryIdTaken) {
          this.autoReconnect = false;
        }
        this.setStatus({ status: "error", type: e.type, message });
      }

      // Bug 11 候補 (a) signaling layer signal: peer-unavailable は「特定 peer に
      // 接続不能」 の signal で、 sleep-wake / migration race では WebRTC layer の
      // dc.close より早く発火する。 error.message から peerId を抽出して caller
      // (PeerProvider) に通知、 caller 側で connectionPhase + players map check で
      // false positive (= room discovery transient) を除外して markStale 呼出。
      // シグナリングの状態は変えない (致命的でない知らせ)。
      if (e.type === "peer-unavailable" && e.message) {
        const peerId = extractPeerIdFromError(e.message);
        if (peerId) {
          this.peerUnavailableCallback?.(peerId);
        }
      }
    });

    peer.on("connection", (dc: DataConnection) => {
      if (!current()) return;
      this.register(dc);
    });

    // 最初の接続が応答なしで止まる場合 (サーバーへの道が無音) も、 試行として見張る。
    if (this.autoReconnect) this.startAttemptWatch(peer);
    return peer;
  }

  /**
   * Subscribe to PeerServer (signaling) status changes.
   *
   * English: This helps show "connected / error" in the UI.
   * 日本語: UI で「シグナリング接続中/失敗」を表示するためのイベントです。
   */
  onPeerStatusChange(cb: (status: PeerServerStatus) => void) {
    this.peerStatusCallback = cb;
    cb(this.peerStatus);
  }

  getPeerStatus(): PeerServerStatus {
    return this.peerStatus;
  }

  /**
   * Subscribe to PeerJS `peer-unavailable` events with peerId extraction.
   *
   * Bug 11 候補 (a) signaling layer 経路で使用。 caller (= PeerProvider) は
   * connectionPhase / players map condition を check した上で markStale を呼ぶ。
   * 起動時 room discovery transient は caller 側で除外、 PeerManager は raw signal
   * のみ expose する設計。
   */
  onPeerUnavailable(cb: (peerId: string) => void) {
    this.peerUnavailableCallback = cb;
  }

  /**
   * Connect to a remote peer.
   *
   * Note: this only starts the process. The connection may still fail depending on ICE.
   * シグナリングが切れている間は PeerJS が接続を作れない (undefined を返す) ので何もしない。
   */
  connect(remoteId: string) {
    const dc = this.peer.connect(remoteId, { label: "game", reliable: true });
    if (!dc) {
      this.log("connect-skipped", `${remoteId} (signaling down)`);
      return;
    }
    this.register(dc);
  }

  private register(dc: DataConnection) {
    this.conns.set(dc.peer, dc);
    this.log("dc-pending", dc.peer);

    // Reflect "pending" state immediately (open=false) so UI doesn't look frozen.
    this.notifyConnectionChange();

    dc.on("open", () => {
      this.log("dc-open", dc.peer);
      this.notifyConnectionChange();
    });

    dc.on("data", (msg: unknown) => {
      for (const cb of this.messageCallbacks.values()) {
        cb(dc.peer, msg as T);
      }
    });

    dc.on("close", () => {
      // 同じ相手と張り直した後に古い接続が閉じても、 一覧に居る新しい接続は消さない。
      const isCurrent = this.conns.get(dc.peer) === dc;
      this.log("dc-close", `${dc.peer}${isCurrent ? "" : " (superseded)"}`);
      if (isCurrent) this.conns.delete(dc.peer);
      this.notifyConnectionChange();
    });

    dc.on("iceStateChanged", (state: RTCIceConnectionState) => {
      this.log("dc-ice", `${dc.peer} ${state}`);
    });

    dc.on("error", (err: unknown) => {
      // Keep UI in sync even if ICE fails before "open".
      // eslint-disable-next-line no-console
      console.error("[PeerManager] DataConnection error", dc.peer, err);
      this.log("dc-error", `${dc.peer} ${(err as { type?: string })?.type ?? ""}`);
      this.notifyConnectionChange();
    });
  }

  private notifyConnectionChange() {
    const connections = Array.from(this.conns.entries()).map(([id, conn]) => ({
      id,
      open: conn.open,
    }));
    this.connectionChangeCallback?.(connections);
  }

  /**
   * Send to all connected peers.
   *
   * English: Use for broadcast-style game state updates.
   * 日本語: 全員に送る（ブロードキャスト）用途。
   */
  send(msg: T) {
    for (const c of this.conns.values()) {
      if (c.open) {
        c.send(msg);
      }
    }
  }

  /**
   * Send to all peers except `excludePeerId`.
   *
   * English: handy when the host relays a client's message to everyone else.
   * 日本語: ホストが「送信者以外に転送」したい時に便利。
   */
  broadcast(msg: T, excludePeerId?: string) {
    for (const [id, c] of this.conns.entries()) {
      if (excludePeerId && id === excludePeerId) continue;
      if (c.open) {
        c.send(msg);
      }
    }
  }

  /**
   * Send to a specific peer.
   */
  sendTo(peerId: string, msg: T) {
    const conn = this.conns.get(peerId);
    if (conn?.open) {
      conn.send(msg);
    }
  }

  onMessage(id: string, cb: (id: string, msg: T) => void) {
    this.messageCallbacks.set(id, cb);
  }

  offMessage(id: string) {
    this.messageCallbacks.delete(id);
  }

  onConnectionChange(cb: (connections: ConnectionStatus[]) => void) {
    this.connectionChangeCallback = cb;
  }

  destroy() {
    this.destroyedByOwner = true;
    this.clearReconnectTimers();
    this.log("destroy");
    this.peer.destroy();
  }

  // ---------------------------------------------------------------------------
  // 自動の再接続 (signaling self-recovery、 思想 doc: design/network-recovery.md
  // 軸 2/3 H3 + 軸 10)
  //
  // シグナリングの WebSocket が切れても、 既に張った P2P の接続は生きている。
  // 繋ぎ直しはこの class が自分で回す: 切断 → 5 秒待つ → 試行 → だめなら
  // 10 / 20 / 30 秒と間隔を空けて、 戻るまで続ける。
  //
  // **開通の知らせが来ない繋ぎ直し**: PeerServer は、 まだ登録が残っている client が
  // 同じ ID・同じ token で繋ぎ直すと、 線を付け替えるだけで開通の知らせ (OPEN) を
  // 返さない (端末の側だけで線が切れ、 サーバーが気づいていないとき = Wi-Fi の瞬断)。
  // PeerJS は `open` を出さないが、 線は実際に通じている (新しい接続の仲介も届く)。
  // そこで、 一度登録された Peer の繋ぎ直しでは、 WebSocket が開いたまま
  // `RECONNECT_PRESUME_OPEN_MS` 何も起きなければ開通と見なす。
  //
  // **応答なしで止まる試行**: サーバーへの道が無音だと WebSocket は接続中のまま
  // 止まり、 PeerJS は何も知らせない。 `RECONNECT_ATTEMPT_TIMEOUT_MS` で捨てて次へ。
  //
  // 作り直し (新しい Peer instance) は、 Peer が閉じてしまったときだけ。 作り直すと
  // 張ってある P2P の接続が全部切れるので、 生きている Peer は `peer.reconnect()` で
  // 同じ instance のまま繋ぎ直す。
  // ---------------------------------------------------------------------------

  /**
   * 繋ぎ直しの試行が進んでいることを保証する (進んでいれば何もしない)。
   * `WsRelayManager.reconnect()` と同じ名前で、 PeerProvider から transport を問わず呼べる。
   */
  reconnect() {
    if (this.destroyedByOwner) return;
    if (this.peerStatus.status === "open") return;
    if (this.reconnectTimer !== undefined || this.attemptTimer !== undefined) {
      return;
    }
    this.attemptReconnect();
  }

  private clearReconnectTimers() {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.stopAttemptWatch();
  }

  private stopAttemptWatch() {
    if (this.attemptTimer !== undefined) {
      clearInterval(this.attemptTimer);
      this.attemptTimer = undefined;
    }
  }

  private scheduleReconnect() {
    if (!this.autoReconnect || this.destroyedByOwner) return;
    if (this.reconnectTimer !== undefined) return;
    const delay =
      RECONNECT_DELAYS_MS[
        Math.min(this.reconnectFailures, RECONNECT_DELAYS_MS.length - 1)
      ];
    this.reconnectFailures++;
    this.log("reconnect-in", `${delay}ms`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.attemptReconnect();
    }, delay);
  }

  private attemptReconnect() {
    if (this.destroyedByOwner) return;
    if (this.peer.destroyed) {
      // eslint-disable-next-line no-console
      console.log("[PeerManager] Peer destroyed — creating new instance");
      this.log("reconnect-recreate");
      this.peer = this.createPeer();
      if (!this.autoReconnect) this.startAttemptWatch(this.peer);
      return;
    }
    if (this.peer.disconnected) {
      try {
        // eslint-disable-next-line no-console
        console.log("[PeerManager] Attempting peer.reconnect()");
        this.log("reconnect-attempt");
        this.peer.reconnect();
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn(
          "[PeerManager] peer.reconnect() threw, destroying + recreating",
          err,
        );
        const old = this.peer;
        this.peer = this.createPeer();
        try {
          old.destroy();
        } catch {
          // ignore
        }
        if (!this.autoReconnect) this.startAttemptWatch(this.peer);
        return;
      }
    }
    this.startAttemptWatch(this.peer);
  }

  /**
   * 進行中の試行を見張る。 終わり方は 4 つ:
   *   - `open` event (普通の開通) → event handler が見張りを止める
   *   - `disconnected` event (失敗) → event handler が次の試行を予約する
   *   - WebSocket は開いたのに何も来ない → 開通と見なす (上の説明)
   *   - 応答なしで時間切れ → この試行を捨てる (`peer.disconnect()` → `disconnected`)
   */
  private startAttemptWatch(peer: PeerLike) {
    this.stopAttemptWatch();
    const startedAt = Date.now();
    let socketOpenSince: number | undefined;
    this.attemptTimer = setInterval(() => {
      if (peer !== this.peer || this.destroyedByOwner) {
        this.stopAttemptWatch();
        return;
      }
      if (this.peerStatus.status === "open") {
        this.stopAttemptWatch();
        return;
      }
      if (peer.destroyed || peer.disconnected) {
        // 失敗。 次の試行は `disconnected` の handler が予約済み。
        this.stopAttemptWatch();
        this.scheduleReconnect();
        return;
      }
      const now = Date.now();
      const ready = socketReadyState(peer);
      if (ready === 1) {
        socketOpenSince ??= now;
        if (
          this.registeredOnce &&
          now - socketOpenSince >= RECONNECT_PRESUME_OPEN_MS
        ) {
          this.stopAttemptWatch();
          this.reconnectFailures = 0;
          this.log("reconnect-presumed-open");
          // eslint-disable-next-line no-console
          console.log(
            "[PeerManager] Signaling socket is open without OPEN from server — treating as reconnected",
          );
          this.setStatus({ status: "open", id: this.localId });
          return;
        }
      } else {
        socketOpenSince = undefined;
      }
      if (now - startedAt >= RECONNECT_ATTEMPT_TIMEOUT_MS) {
        this.stopAttemptWatch();
        this.log("reconnect-timeout");
        // eslint-disable-next-line no-console
        console.log("[PeerManager] Signaling attempt timed out — retrying later");
        try {
          peer.disconnect(); // → `disconnected` event → scheduleReconnect()
        } catch {
          this.scheduleReconnect();
        }
      }
    }, ATTEMPT_POLL_MS);
  }

  /**
   * The brokering ID of this peer.
   *
   * English: We always generate and pass an ID, so we can return it immediately.
   * 日本語: ID は自前生成しているので、PeerServer の接続前でも返せます。
   */
  id() {
    return this.localId;
  }

  getPeerOptions(): PeerOptions {
    return this.peer.options;
  }

  getConnections(): ConnectionStatus[] {
    return Array.from(this.conns.entries()).map(([id, conn]) => ({
      id,
      open: conn.open,
    }));
  }

  setAsBeaconHolder() {
    this.isBeaconHolder = true;
    this.beaconHolderId = this.localId;
    this.log("role=host");
  }

  getIsBeaconHolder(): boolean {
    return this.isBeaconHolder;
  }

  /** Reset beacon-holder role flags for migration. */
  clearBeaconHolder() {
    this.isBeaconHolder = false;
    this.beaconHolderId = undefined;
  }

  /** Close and remove a specific peer's connection (e.g., stale beacon holder after migration). */
  disconnectPeer(peerId: string) {
    const conn = this.conns.get(peerId);
    if (conn) {
      try {
        conn.close();
      } catch {
        // ignore
      }
      this.conns.delete(peerId);
      this.notifyConnectionChange();
    }
  }

  setBeaconHolderId(id: string) {
    if (this.beaconHolderId !== id) this.log("host-id", id);
    this.beaconHolderId = id;
  }

  getBeaconHolderId(): string | undefined {
    return this.beaconHolderId;
  }

  /**
   * Get IDs of currently open (connected) peers.
   */
  getConnectedPeerIds(): string[] {
    return Array.from(this.conns.entries())
      .filter(([_, conn]) => conn.open)
      .map(([id, _]) => id);
  }
}
