import type { DataConnection } from "peerjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isFatalPeerError,
  type PeerLike,
  PeerManager,
  type PeerServerStatus,
  RECONNECT_ATTEMPT_TIMEOUT_MS,
  RECONNECT_DELAYS_MS,
  RECONNECT_PRESUME_OPEN_MS,
} from "./PeerManager";

/**
 * シグナリングの状態の決め方と、 自動の再接続の test。
 *
 * 思想 doc: `design/network-recovery.md` 軸 10。 PeerJS の代わりに、 同じ順序で event を
 * 出す fake を差し込む (PeerJS v1.5.5 の `lib/peer.ts` の振る舞い: 線が切れると
 * `error(network)` → `disconnected`、 致命的な error は `error` → `destroy()` か
 * `disconnect()`、 `peer-unavailable` は `error` だけ)。
 */

type Handler = (...args: unknown[]) => void;

class FakeDc {
  open = false;
  private handlers = new Map<string, Handler[]>();
  constructor(readonly peer: string) {}
  on(ev: string, cb: Handler) {
    this.handlers.set(ev, [...(this.handlers.get(ev) ?? []), cb]);
  }
  emit(ev: string, ...args: unknown[]) {
    for (const cb of this.handlers.get(ev) ?? []) cb(...args);
  }
  close() {
    this.open = false;
    this.emit("close");
  }
  send() {}
}

class FakePeer {
  destroyed = false;
  disconnected = false;
  options = {};
  /** PeerJS の `peer.socket._socket` (内部の WebSocket) の代わり。 */
  socket: { _socket?: { readyState: number } } = {
    _socket: { readyState: 0 },
  };
  reconnectCalls = 0;
  /** `reconnect()` が呼ばれた時刻 (fake timer の Date.now())。 */
  reconnectAt: number[] = [];
  disconnectCalls = 0;
  lastDc?: FakeDc;
  private handlers = new Map<string, Handler[]>();

  constructor(readonly id: string) {}

  on(ev: string, cb: Handler) {
    this.handlers.set(ev, [...(this.handlers.get(ev) ?? []), cb]);
  }
  emit(ev: string, ...args: unknown[]) {
    for (const cb of this.handlers.get(ev) ?? []) cb(...args);
  }
  connect(id: string) {
    if (this.disconnected) return undefined;
    this.lastDc = new FakeDc(id);
    return this.lastDc as unknown as DataConnection;
  }
  reconnect() {
    this.reconnectCalls++;
    this.reconnectAt.push(Date.now());
    if (this.destroyed) throw new Error("destroyed");
    this.disconnected = false;
    this.socket._socket = { readyState: 0 };
  }
  disconnect() {
    if (this.disconnected) return;
    this.disconnectCalls++;
    this.disconnected = true;
    this.socket._socket = undefined;
    this.emit("disconnected", this.id);
  }
  destroy() {
    if (this.destroyed) return;
    this.disconnect();
    this.destroyed = true;
    this.emit("close");
  }

  // --- サーバー側・回線側の出来事 ---
  /** サーバーが登録して開通を知らせた。 */
  serverOpens() {
    if (this.socket._socket) this.socket._socket.readyState = 1;
    this.emit("open", this.id);
  }
  /** 線が切れた (PeerJS: error(network) → disconnect())。 */
  lineDrops() {
    this.emit("error", { type: "network", message: "Lost connection to server." });
    this.disconnect();
  }
  /** WebSocket は開いたが、 サーバーは開通を知らせない (登録が残っていた)。 */
  socketOpensSilently() {
    if (this.socket._socket) this.socket._socket.readyState = 1;
  }
  incoming(peerId: string): FakeDc {
    const dc = new FakeDc(peerId);
    this.emit("connection", dc);
    return dc;
  }
}

const setup = (
  opts: { autoReconnect?: boolean; retryIdTaken?: boolean } = {
    autoReconnect: true,
  },
) => {
  const peers: FakePeer[] = [];
  const statuses: PeerServerStatus[] = [];
  const pm = new PeerManager<unknown>(
    "me",
    {},
    {
      ...opts,
      label: "test",
      createPeer: (id) => {
        const p = new FakePeer(id);
        peers.push(p);
        return p as unknown as PeerLike;
      },
    },
  );
  pm.onPeerStatusChange((s) => statuses.push(s));
  return { pm, peers, statuses, last: () => statuses[statuses.length - 1] };
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("isFatalPeerError", () => {
  it("Peer を閉じない種類は致命的でない", () => {
    for (const t of ["peer-unavailable", "webrtc", "disconnected", "network"]) {
      expect(isFatalPeerError(t)).toBe(false);
    }
  });
  it("それ以外 (種類なしを含む) は致命的", () => {
    for (const t of ["unavailable-id", "server-error", "invalid-key", undefined]) {
      expect(isFatalPeerError(t)).toBe(true);
    }
  });
});

describe("シグナリングの状態は、 線が開いているかだけを表す", () => {
  it("peer-unavailable では状態が open のまま。 個別の通知は届く", () => {
    const { pm, peers, last } = setup();
    const unavailable: string[] = [];
    pm.onPeerUnavailable((id) => unavailable.push(id));
    peers[0].serverOpens();
    peers[0].emit("error", {
      type: "peer-unavailable",
      message: "Could not connect to peer la-room",
    });
    expect(last()).toEqual({ status: "open", id: "me" });
    expect(unavailable).toEqual(["la-room"]);
    // 状態が error になっていないので、 時間がたっても変わらない
    vi.advanceTimersByTime(60_000);
    expect(last()).toEqual({ status: "open", id: "me" });
  });

  it("webrtc の error でも状態は open のまま", () => {
    const { peers, last } = setup();
    peers[0].serverOpens();
    peers[0].emit("error", { type: "webrtc", message: "x" });
    expect(last().status).toBe("open");
  });

  it("線が切れると disconnected (error(network) では error にしない)", () => {
    const { peers, statuses, last } = setup();
    peers[0].serverOpens();
    peers[0].lineDrops();
    expect(last()).toEqual({ status: "disconnected" });
    expect(statuses.some((s) => s.status === "error")).toBe(false);
  });

  it("致命的な error (unavailable-id) は error として知らせる", () => {
    const { peers, statuses } = setup({ autoReconnect: false });
    peers[0].emit("error", { type: "unavailable-id", message: 'ID "me" is taken' });
    expect(statuses).toContainEqual({
      status: "error",
      type: "unavailable-id",
      message: 'ID "me" is taken',
    });
  });
});

describe("自動の再接続", () => {
  it("切れて 5 秒後に同じ Peer で繋ぎ直し、 サーバーが開通を知らせれば open", () => {
    const { peers, last } = setup();
    peers[0].serverOpens();
    peers[0].lineDrops();
    vi.advanceTimersByTime(RECONNECT_DELAYS_MS[0] - 1);
    expect(peers[0].reconnectCalls).toBe(0);
    vi.advanceTimersByTime(1);
    expect(peers[0].reconnectCalls).toBe(1);
    expect(peers).toHaveLength(1); // 作り直さない (P2P の接続を切らないため)
    peers[0].serverOpens();
    expect(last()).toEqual({ status: "open", id: "me" });
  });

  it("繋ぎ直しで WebSocket は開いたのに開通の知らせが来ない → 開通と見なす", () => {
    const { peers, last } = setup();
    peers[0].serverOpens();
    peers[0].lineDrops();
    vi.advanceTimersByTime(RECONNECT_DELAYS_MS[0]);
    peers[0].socketOpensSilently();
    vi.advanceTimersByTime(RECONNECT_PRESUME_OPEN_MS - 300);
    expect(last().status).toBe("disconnected");
    vi.advanceTimersByTime(600);
    expect(last()).toEqual({ status: "open", id: "me" });
    // 以後は試行しない
    vi.advanceTimersByTime(120_000);
    expect(peers[0].reconnectCalls).toBe(1);
  });

  it("一度も登録されていない Peer では、 開通の知らせ無しに開通と見なさない", () => {
    const { peers, statuses } = setup();
    peers[0].socketOpensSilently();
    vi.advanceTimersByTime(RECONNECT_PRESUME_OPEN_MS * 3);
    expect(statuses.some((s) => s.status === "open")).toBe(false);
  });

  it("応答なしで止まる試行は時間切れで捨て、 間隔を空けて繰り返す", () => {
    const { peers, last } = setup();
    peers[0].serverOpens();
    peers[0].lineDrops();
    // 1 回目: 5 秒後に試行 → 8 秒応答なし → 捨てる
    vi.advanceTimersByTime(RECONNECT_DELAYS_MS[0]);
    expect(peers[0].reconnectCalls).toBe(1);
    vi.advanceTimersByTime(RECONNECT_ATTEMPT_TIMEOUT_MS + 300);
    expect(peers[0].disconnectCalls).toBe(2); // 線が切れた分 + 試行を捨てた分
    expect(last().status).toBe("disconnected");
    // 捨てた後の待ちは 10 秒、 20 秒、 以後 30 秒で頭打ち。 試行どうしの間隔 =
    // 試行の時間切れ (8 秒) + 待ち。
    vi.advanceTimersByTime(200_000);
    const at = peers[0].reconnectAt;
    const gaps = at.slice(1, 5).map((t, i) => t - at[i]);
    const want = [1, 2, 3, 3].map(
      (k) => RECONNECT_ATTEMPT_TIMEOUT_MS + RECONNECT_DELAYS_MS[k],
    );
    expect(gaps).toHaveLength(4);
    gaps.forEach((g, i) => {
      expect(Math.abs(g - want[i])).toBeLessThanOrEqual(300);
    });
  });

  it("すぐ失敗する試行 (サーバーが断る) も、 戻るまで続ける", () => {
    const { peers, last } = setup();
    peers[0].serverOpens();
    peers[0].lineDrops();
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(RECONNECT_DELAYS_MS[Math.min(i, 3)]);
      expect(peers[0].reconnectCalls).toBe(i + 1);
      peers[0].lineDrops(); // 断られた
    }
    vi.advanceTimersByTime(RECONNECT_DELAYS_MS[3]);
    peers[0].serverOpens();
    expect(last().status).toBe("open");
  });

  it("成功すると待ちの間隔は最初に戻る", () => {
    const { peers } = setup();
    peers[0].serverOpens();
    peers[0].lineDrops();
    vi.advanceTimersByTime(RECONNECT_DELAYS_MS[0]);
    peers[0].lineDrops();
    vi.advanceTimersByTime(RECONNECT_DELAYS_MS[1]);
    peers[0].serverOpens();
    peers[0].lineDrops();
    vi.advanceTimersByTime(RECONNECT_DELAYS_MS[0]);
    expect(peers[0].reconnectCalls).toBe(3);
  });

  it("最初の接続が応答なしで止まっても、 捨てて試し直す (サーバーに最初から届かない)", () => {
    const { peers, statuses, last } = setup();
    vi.advanceTimersByTime(RECONNECT_ATTEMPT_TIMEOUT_MS + 300);
    expect(last().status).toBe("disconnected");
    vi.advanceTimersByTime(RECONNECT_DELAYS_MS[0]);
    expect(peers[0].reconnectCalls).toBe(1);
    peers[0].serverOpens(); // サーバーが後から立った
    expect(last().status).toBe("open");
    expect(statuses.filter((s) => s.status === "open")).toHaveLength(1);
  });

  it("Peer が閉じてしまったら作り直す。 古い Peer の遅れた event は無視する", () => {
    const { peers, last } = setup({ autoReconnect: true, retryIdTaken: true });
    // 開通の前の致命的な error: PeerJS は error → destroy()
    peers[0].emit("error", { type: "server-error", message: "x" });
    peers[0].destroy();
    vi.advanceTimersByTime(RECONNECT_DELAYS_MS[0]);
    expect(peers).toHaveLength(2);
    peers[1].serverOpens();
    expect(last().status).toBe("open");
    peers[0].emit("disconnected", "me"); // 古い Peer から
    peers[0].emit("error", { type: "server-error", message: "late" });
    expect(last().status).toBe("open");
  });

  it("入口の ID を別の client に取られたら (retryIdTaken なし) 繋ぎ直しを止める", () => {
    const { peers, statuses } = setup({ autoReconnect: true });
    peers[0].serverOpens();
    peers[0].lineDrops();
    vi.advanceTimersByTime(RECONNECT_DELAYS_MS[0]);
    // 繋ぎ直したら ID-TAKEN: PeerJS は error → disconnect()
    peers[0].emit("error", { type: "unavailable-id", message: 'ID "me" is taken' });
    peers[0].disconnect();
    expect(statuses.some((s) => s.status === "error" && s.type === "unavailable-id")).toBe(true);
    vi.advanceTimersByTime(300_000);
    expect(peers[0].reconnectCalls).toBe(1);
    expect(peers).toHaveLength(1);
  });

  it("試し直しても直らない error (invalid-key) は止めて、 error を表示に残す", () => {
    const { peers, last } = setup();
    peers[0].emit("error", { type: "invalid-key", message: "bad key" });
    peers[0].destroy();
    expect(last()).toEqual({ status: "error", type: "invalid-key", message: "bad key" });
    vi.advanceTimersByTime(300_000);
    expect(peers).toHaveLength(1);
  });

  it("destroy() の後は何もしない", () => {
    const { pm, peers } = setup();
    peers[0].serverOpens();
    peers[0].lineDrops();
    pm.destroy();
    vi.advanceTimersByTime(300_000);
    expect(peers[0].reconnectCalls).toBe(0);
    expect(peers).toHaveLength(1);
  });

  it("autoReconnect なし (probe) では自分からは繋ぎ直さない", () => {
    const { peers } = setup({ autoReconnect: false });
    peers[0].serverOpens();
    peers[0].lineDrops();
    vi.advanceTimersByTime(300_000);
    expect(peers[0].reconnectCalls).toBe(0);
  });
});

describe("接続の一覧", () => {
  it("同じ相手と張り直した後、 古い接続が閉じても新しい接続は一覧に残る", () => {
    const { pm, peers } = setup();
    peers[0].serverOpens();
    const first = peers[0].incoming("friend");
    first.open = true;
    first.emit("open");
    const second = peers[0].incoming("friend");
    second.open = true;
    second.emit("open");
    first.close();
    expect(pm.getConnectedPeerIds()).toEqual(["friend"]);
    second.close();
    expect(pm.getConnectedPeerIds()).toEqual([]);
  });

  it("シグナリングが切れている間の connect() は何もしない (例外を出さない)", () => {
    const { pm, peers } = setup();
    peers[0].serverOpens();
    peers[0].lineDrops();
    expect(() => pm.connect("someone")).not.toThrow();
    expect(pm.getConnections()).toEqual([]);
  });
});
