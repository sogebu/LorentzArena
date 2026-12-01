import {
  createContext,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  buildPeerOptionsFromEnv,
  getNetworkingEnvSummary,
  getNetworkTransportModeFromEnv,
  getTurnCredentialUrlFromEnv,
  getWsRelayUrlFromEnv,
} from "../config/peer";
import { logConnectionEvent } from "../services/connectionLog";
import { fetchTurnCredentials } from "../services/turnCredentials";
import {
  colorForJoinOrder,
  colorForPlayerId,
} from "../components/game/colors";
import { SNAPSHOT_BROADCAST_INTERVAL_MS } from "../components/game/constants";
import { buildSnapshot } from "../components/game/snapshot";
import { PeerManager, type PeerServerStatus } from "../services/PeerManager";
import { WsRelayManager, type WsRelayStatus } from "../services/WsRelayManager";
import { useGameStore } from "../stores/game-store";
import type { ConnectionStatus, Message } from "../types";
import {
  appendToJoinRegistry,
  discoverBeaconHolder,
  isPingMessage,
  isRedirectMessage,
  type NetworkManager,
  performDemotion,
  registerHostRelay,
  registerPeerOrderListener,
  transferLighthouseOwnership,
} from "./peer-helpers";

type ActiveTransport = "peerjs" | "wsrelay";
type NetworkStatus = PeerServerStatus | WsRelayStatus;
// NetworkManager 型は peer-helpers で定義・re-export (component consumer も本 file
// 経由で使えるよう互換維持)。
export type { NetworkManager };

/**
 * Auto-connection phase for PeerJS mode.
 *
 * "trying-host": Attempting to claim the beacon ID (la-{roomName}).
 *   - If successful → we are the first peer. Create beacon + game PM with random ID → host.
 *   - If "unavailable-id" → someone else holds the beacon → move to "connecting-client".
 *
 * "connecting-client": Registered with a random ID, connecting to the beacon for redirect.
 *
 * "connected": Connected (as host or client).
 *
 * "manual": WS Relay mode or manual override — uses old manual flow.
 */
type ConnectionPhase =
  | "trying-host"
  | "connecting-client"
  | "connected"
  | "manual";

interface PeerContextValue {
  peerManager: NetworkManager | null;
  connections: ConnectionStatus[];
  myId: string | null;
  peerStatus: NetworkStatus;
  networkingEnv: ReturnType<typeof getNetworkingEnvSummary>;
  activeTransport: ActiveTransport;
  availableTransports: ActiveTransport[];
  autoFallbackTriggered: boolean;
  connectionPhase: ConnectionPhase;
  roomName: string;
  isHost: boolean;
  getPlayerColor: (peerId: string) => string;
  joinRegistryVersion: number;
  setActiveTransport: (transport: ActiveTransport) => void;
}

export const PeerContext = createContext<PeerContextValue | null>(null);

interface PeerProviderProps {
  children: ReactNode;
  roomName: string;
}

// --- Network timing constants ---
// Stage G: heartbeat 積極化 (旧 3s/8s → 1s/2.5s)。Authority 解体後は
// false positive のコストがほぼゼロ (state 引き継ぎなし、再選出だけ) のため
// 誤検知寄りに振って切断検知を高速化。
const HEARTBEAT_INTERVAL = 1000; // Host sends ping every 1s
const HEARTBEAT_TIMEOUT = 2500; // Client triggers migration after 2.5s without ping
// 入室の期限: ホストとまだ繋がっていない間 (入口 → redirect → ホストとの接続 → 最初の ping)
// は HEARTBEAT_TIMEOUT で見張らない。 回線が遅いと接続だけで数秒かかり、 2.5 秒で見張ると
// 「ホストが落ちた」 と早合点して 1 人だけのホストになる (同じ部屋にホストが 2 人)。
// 今のホストから最初の ping が届くまではこの期限で待ち、 過ぎたら従来どおり migration の
// 経路 (入口を探し直す → だめなら 1 人で始める) に入る。
const JOIN_TIMEOUT = 15000;
// シグナリングが戻らず、 かつ生きている相手が居ない状態がこれだけ続いたら、 画面を塞ぐ
// 表示 (SignalingLostOverlay) を出す。
const SIGNALING_DEAD_DELAY = 10000;
const BEACON_TIMEOUT = 8000; // Beacon fallback: give up and become solo host
const ELECTED_HOST_TIMEOUT = 10000; // Wait for elected host before beacon fallback
const REDIRECT_TIMEOUT = 10000; // Wait for redirected host before retrying beacon
const MAX_REDIRECT_ATTEMPTS = 3; // Max beacon redirect retries for new clients
const MAX_BEACON_RETRIES = 3; // Beacon acquisition failures before demotion
const HOST_HIDDEN_GRACE = 1500; // Destroy beacon holder's PeerManager after this long hidden (must be < HEARTBEAT_TIMEOUT)
// Stage 2 (2026-04-21): Host self-verification probe timings.
// BACKUP_MS = 30s: 主トリガーは visibilitychange → visible。probe 1 回 ~500ms-2s の
// STUN/ICE 負荷があり、症状 1 は visibility 復帰の ~1s race で発生するため、それ以外
// の経路 (network blip 等) 用の汎用 backup は低頻度で十分。
// TIMEOUT_MS = 8s: beacon 不到達時に「assume OK」で打ち切り。短すぎると transient
// 障害で false-positive demote → 逆 split を誘発。8s は既存 BEACON_TIMEOUT と同値。
const HOST_SELF_VERIFY_BACKUP_MS = 30000;
const HOST_SELF_VERIFY_TIMEOUT_MS = 8000;

export const PeerProvider = ({ children, roomName }: PeerProviderProps) => {
  const [peerManager, setPeerManager] = useState<NetworkManager | null>(null);
  const [connections, setConnections] = useState<ConnectionStatus[]>([]);
  const [myId, setMyId] = useState<string | null>(null);
  const [peerStatus, setPeerStatus] = useState<NetworkStatus>({
    status: "connecting",
  });
  const [connectionPhase, setConnectionPhase] =
    useState<ConnectionPhase>("trying-host");

  const networkingEnvBase = useMemo(() => getNetworkingEnvSummary(), []);
  const preferredTransportMode = useMemo(
    () => getNetworkTransportModeFromEnv(),
    [],
  );
  const wsRelayUrl = useMemo(() => getWsRelayUrlFromEnv(), []);
  const turnCredentialUrl = useMemo(() => getTurnCredentialUrlFromEnv(), []);
  const localIdRef = useRef(Math.random().toString(36).substring(2, 11));
  // このタブがシグナリングサーバーに一度でも繋がったか。 繋がる前に届かないのと、
  // 繋がった後に切れるのとでは、 出す表示を分ける (SignalingLostOverlay)。
  const everOpenRef = useRef(false);
  // app 層で「応答なし」 と認定された peer。 画面を塞ぐ表示を出すかどうかの判定
  // (生きている相手が居るか) に使う。
  const staleFrozenIds = useGameStore((s) => s.staleFrozenIds);

  // Dynamic TURN credentials fetched from Cloudflare Worker.
  const [dynamicIceServers, setDynamicIceServers] = useState<
    RTCIceServer[] | null
  >(null);
  const [credentialsFetched, setCredentialsFetched] = useState(
    !turnCredentialUrl,
  );

  const roomPeerId = `la-${roomName}`;

  const availableTransports = useMemo<ActiveTransport[]>(
    () => (wsRelayUrl ? ["peerjs", "wsrelay"] : ["peerjs"]),
    [wsRelayUrl],
  );

  const [activeTransport, setActiveTransportState] = useState<ActiveTransport>(
    () => {
      if (preferredTransportMode === "wsrelay" && wsRelayUrl) {
        return "wsrelay";
      }
      return "peerjs";
    },
  );
  const [autoFallbackTriggered, setAutoFallbackTriggered] = useState(false);

  // Incremented on all host/client role changes (migration, solo host, demotion).
  // Added to deps of effects that check getIsHost() to force re-evaluation.
  const [roleVersion, setRoleVersion] = useState(0);

  // Ordered list of peer IDs (excluding host) for migration election.
  // Updated by the host on connection changes and by clients on peerList receipt.
  const peerOrderRef = useRef<string[]>([]);

  // Append-only registry of all peers that ever connected, in join order.
  // Used for deterministic color assignment via golden angle.
  // Never shrinks — disconnected peers keep their index for color stability.
  const joinRegistryRef = useRef<string[]>([]);
  // Version counter: incremented when joinRegistry changes, triggers color recalculation
  const [joinRegistryVersion, setJoinRegistryVersion] = useState(0);

  // Register both standard message handlers on a peer manager.
  // Called at 5 points: host init, client init, WS relay init, migration (new host), migration (solo fallback).
  const registerStandardHandlers = useCallback(
    (pm: NetworkManager) => {
      registerHostRelay(pm);
      registerPeerOrderListener(pm, peerOrderRef, joinRegistryRef, () =>
        setJoinRegistryVersion((v) => v + 1),
      );
    },
    [],
  );

  // Deterministic color from join order (golden angle separation).
  // All players (including host) are in joinRegistry. Index determines color.
  // Fallback to hash-based color if peer not yet in registry.
  const getPlayerColor = useCallback(
    (peerId: string): string => {
      const idx = joinRegistryRef.current.indexOf(peerId);
      if (idx >= 0) return colorForJoinOrder(idx);
      return colorForPlayerId(peerId); // fallback
    },
    [],
  );

  const setActiveTransport = useCallback(
    (transport: ActiveTransport) => {
      if (transport === "wsrelay" && !wsRelayUrl) return;
      setAutoFallbackTriggered(false);
      setActiveTransportState(transport);
      setConnectionPhase("manual");
    },
    [wsRelayUrl],
  );

  const networkingEnv = useMemo(
    () => ({
      ...networkingEnvBase,
      activeTransport,
    }),
    [networkingEnvBase, activeTransport],
  );

  // Fetch dynamic TURN credentials from Cloudflare Worker (once on mount).
  useEffect(() => {
    if (!turnCredentialUrl) return;
    let cancelled = false;
    fetchTurnCredentials(turnCredentialUrl).then((servers) => {
      if (cancelled) return;
      if (servers.length > 0) setDynamicIceServers(servers);
      setCredentialsFetched(true);
    });
    return () => {
      cancelled = true;
    };
  }, [turnCredentialUrl]);

  // WS Relay: manual mode (現状維持)
  useEffect(() => {
    if (activeTransport !== "wsrelay") return;

    const localId = localIdRef.current;

    if (!wsRelayUrl) {
      setPeerManager(null);
      setConnections([]);
      setMyId(localId);
      setPeerStatus({
        status: "error",
        type: "config_error",
        message: "VITE_WS_RELAY_URL is not set.",
      });
      return;
    }

    setConnectionPhase("manual");
    const pm = new WsRelayManager<Message>(localId, { url: wsRelayUrl });
    setMyId(localId);

    pm.onPeerStatusChange((status) => setPeerStatus(status));
    pm.onConnectionChange((conns) => setConnections(conns));
    registerStandardHandlers(pm);
    setPeerManager(pm);

    return () => {
      pm.destroy();
    };
  }, [activeTransport, wsRelayUrl, registerStandardHandlers]);

  // Beacon ref: shared between Phase 1 (initial host) and beacon effect (migrated host).
  const beaconRef = useRef<PeerManager<Message> | null>(null);

  // PeerJS: Phase 1 — ビーコンプローブ + ゲーム PM 作成
  // la-{roomName} はビーコン（発見専用）としてのみ使用。
  // ホストもクライアントも全員ランダム ID でゲーム接続する。
  useEffect(() => {
    if (activeTransport !== "peerjs") return;
    if (connectionPhase !== "trying-host") return;
    if (!credentialsFetched) return;

    let ownedBeacon = true;
    let ownedGame = true;
    let gamePm: PeerManager<Message> | null = null;
    const localId = localIdRef.current;

    // Step 1: ビーコン ID (la-{roomName}) の取得を試みる。
    // autoReconnect: サーバーに最初から届かない場合も、 届くまで自分で試し直す。
    const beaconPm = new PeerManager<Message>(
      roomPeerId,
      buildPeerOptionsFromEnv(dynamicIceServers),
      { autoReconnect: true, label: "beacon" },
    );

    // 「開通したら入室する」 の処理は最初の 1 回だけ。 PeerManager はシグナリングが
    // 繋がり直すたびに `open` を知らせるので、 ここで止めないと入室の手順 (ゲーム PM の
    // 作成・ホスト就任) が再接続のたびに走る。
    let beaconOpened = false;
    let gameJoined = false;
    let abandoned = false; // クライアントに回った後・入口を手放した後の遅れた status を捨てる

    beaconPm.onPeerStatusChange((status) => {
      if (abandoned) return;
      if (status.status === "open") {
        if (beaconOpened) return;
        beaconOpened = true;
        // ビーコン取得成功 → このルームの最初のピア（ホスト）
        ownedBeacon = false; // beaconRef に移譲
        beaconRef.current = beaconPm;

        // Step 2: ランダム ID でゲーム用 PM を作成
        gamePm = new PeerManager<Message>(
          localId,
          buildPeerOptionsFromEnv(dynamicIceServers),
          { autoReconnect: true, retryIdTaken: true, label: "game" },
        );

        const gpm = gamePm; // local binding for closure (gamePm is non-null here)
        gpm.onPeerStatusChange((gameStatus) => {
          setPeerStatus(gameStatus);
          if (gameStatus.status === "open") {
            if (gameJoined) return;
            gameJoined = true;
            everOpenRef.current = true;
            ownedGame = false; // setPeerManager に移譲
            gpm.setAsBeaconHolder();
            setMyId(localId);
            appendToJoinRegistry(joinRegistryRef, [], localId);
            registerStandardHandlers(gpm);
            setPeerManager(gpm);
            setConnectionPhase("connected");

            // ビーコンに redirect ハンドラを登録（ゲーム PM の ID が確定してから）
            beaconPm.onConnectionChange((conns) => {
              for (const conn of conns) {
                if (conn.open) {
                  beaconPm.sendTo(conn.id, {
                    type: "redirect",
                    hostId: localId,
                  } as Message);
                }
              }
            });
            // プローブ中に接続してきたクライアントにも redirect を送信
            for (const peerId of beaconPm.getConnectedPeerIds()) {
              beaconPm.sendTo(peerId, {
                type: "redirect",
                hostId: localId,
              } as Message);
            }
          } else if (gameStatus.status === "error" && !gameJoined) {
            // 入室の前にゲーム PM が失敗 → ビーコンも解放して他ピアがホストになれるようにする。
            // 入室の後の error ではビーコンを手放さない (シグナリングは自動で繋ぎ直す)。
            if (beaconRef.current) {
              beaconRef.current.destroy();
              beaconRef.current = null;
            }
          }
        });

        gamePm.onConnectionChange((conns) => setConnections(conns));
      } else if (
        status.status === "error" &&
        status.type === "unavailable-id"
      ) {
        if (!beaconOpened) {
          // 既にビーコンが存在 → クライアントモードへ
          abandoned = true;
          ownedBeacon = false;
          beaconPm.destroy();
          setConnectionPhase("connecting-client");
        } else if (beaconRef.current === beaconPm) {
          // シグナリングが切れている間に、 別のホストが入口を取った。 取り返しに行かず
          // 手放して、 beacon effect の contention 処理 (再取得 → だめなら降格) に任せる。
          // eslint-disable-next-line no-console
          console.log(
            "[PeerProvider] Beacon lost to another host during signaling outage — releasing",
          );
          abandoned = true;
          beaconPm.destroy();
          beaconRef.current = null;
          setRoleVersion((v) => v + 1);
        }
      } else if (
        !beaconOpened &&
        (status.status === "error" || status.status === "disconnected")
      ) {
        // サーバーにまだ届いていない (ネットワーク障害等) → UI に表示。
        // beaconPm は届くまで自分で試し直す。
        setPeerStatus(status);
      }
    });

    return () => {
      if (ownedBeacon) beaconPm.destroy();
      if (ownedGame && gamePm) gamePm.destroy();
    };
  }, [
    activeTransport,
    connectionPhase,
    roomPeerId,
    credentialsFetched,
    dynamicIceServers,
    registerStandardHandlers,
  ]);

  // PeerJS: Phase 2 — ランダム ID でクライアント接続
  useEffect(() => {
    if (activeTransport !== "peerjs") return;
    if (connectionPhase !== "connecting-client") return;
    if (!credentialsFetched) return;

    let owned = true;

    const localId = localIdRef.current;
    const pm = new PeerManager<Message>(
      localId,
      buildPeerOptionsFromEnv(dynamicIceServers),
      { autoReconnect: true, retryIdTaken: true, label: "game" },
    );

    // 入室の手順は最初の開通の 1 回だけ。 シグナリングが繋がり直したときに走らせると、
    // 送り先 (beaconHolderId) が本当のホストから入口の ID に書き換わり、 ゲームのデータが
    // どこにも届かなくなる。
    let joined = false;

    pm.onPeerStatusChange((status) => {
      setPeerStatus(status);
      if (status.status === "open") {
        if (joined) return;
        joined = true;
        everOpenRef.current = true;
        // シグナリング接続OK → ビーコン (la-{roomName}) に接続して redirect を待つ
        owned = false;
        pm.setBeaconHolderId(roomPeerId);
        pm.connect(roomPeerId);
        setMyId(localId);
        if (appendToJoinRegistry(joinRegistryRef, [localId])) {
          setJoinRegistryVersion((v) => v + 1);
        }
        registerStandardHandlers(pm);
        setPeerManager(pm);
        setConnectionPhase("connected");
      }
    });

    // Handle redirect from beacon.
    // la-{roomName} is always a beacon (discovery-only). The first message
    // will be { type: "redirect", hostId: "actual-host-random-id" }.
    let redirectTimer: ReturnType<typeof setTimeout> | undefined;
    let redirectAttempts = 0;

    const followRedirect = (hostId: string) => {
      pm.disconnectPeer(roomPeerId);
      pm.setBeaconHolderId(hostId);
      pm.connect(hostId);
      pm.offMessage("redirect_handler");

      redirectTimer = setTimeout(() => {
        const conns = pm.getConnectedPeerIds();
        if (conns.includes(hostId)) return; // connected — ok
        redirectAttempts++;
        if (redirectAttempts >= MAX_REDIRECT_ATTEMPTS) {
          // eslint-disable-next-line no-console
          console.log("[PeerProvider] Max redirect retries reached — giving up");
          return;
        }
        // eslint-disable-next-line no-console
        console.log("[PeerProvider] Redirect target", hostId, "unreachable — retrying beacon (attempt", redirectAttempts, ")");
        pm.disconnectPeer(hostId);
        pm.setBeaconHolderId(roomPeerId);
        pm.connect(roomPeerId);
        pm.onMessage("redirect_handler", (_s, m) => {
          if (isRedirectMessage(m)) {
            followRedirect(m.hostId);
          }
        });
      }, REDIRECT_TIMEOUT);
    };

    pm.onMessage("redirect_handler", (_senderId, msg) => {
      if (isRedirectMessage(msg)) {
        // eslint-disable-next-line no-console
        console.log("[PeerProvider] Redirect from beacon → real host:", msg.hostId);
        followRedirect(msg.hostId);
      }
    });

    pm.onConnectionChange((conns) => setConnections(conns));

    return () => {
      clearTimeout(redirectTimer);
      if (owned) pm.destroy();
      pm.offMessage("redirect_handler");
    };
  }, [
    activeTransport,
    connectionPhase,
    roomPeerId,
    credentialsFetched,
    dynamicIceServers,
    registerStandardHandlers,
  ]);

  // Auto-fallback: PeerJS → WS Relay
  useEffect(() => {
    if (preferredTransportMode !== "auto") return;
    if (!wsRelayUrl) return;
    if (activeTransport !== "peerjs") return;
    if (peerStatus.status !== "error") return;
    if (
      peerStatus.type === "unavailable-id" ||
      peerStatus.type === "ws_error" ||
      peerStatus.type === "relay_error" ||
      peerStatus.type === "config_error"
    ) {
      return;
    }
    setAutoFallbackTriggered(true);
    setActiveTransportState("wsrelay");
  }, [preferredTransportMode, wsRelayUrl, activeTransport, peerStatus]);

  // Per-peer 軸 signaling layer 経路 (Bug 11 plan 候補 (a) layer 3): PeerJS の
  // peer-unavailable error は sleep-wake / migration race で WebRTC layer の
  // dc.close より早く発火する signal。 PeerManager から peerId を抽出した raw signal
  // を受け、 PeerProvider 側で false positive 除外 condition を check して markStaleId
  // を呼ぶ。 思想 doc: design/network-recovery.md 軸 2 (3 layer 独立 fault detector)。
  //
  // condition (= false positive 除外):
  // - `connectionPhase === "connected"` で起動時 room discovery transient を除外
  //   (= trying-host / trying-fallback 中の peer-unavailable は roomPeerId に対する
  //   ものが多く markStale 対象として無意味)
  // - `players.has(peerId)` で markStale 対象が players map に存在することを確認
  //   (= roomPeerId / unknown ID への試行 fail は markStale 不要)
  useEffect(() => {
    if (!peerManager) return;
    if (!(peerManager instanceof PeerManager)) return;
    peerManager.onPeerUnavailable((peerId) => {
      if (connectionPhase !== "connected") return;
      const players = useGameStore.getState().players;
      if (!players.has(peerId)) return;
      // eslint-disable-next-line no-console
      console.log(
        "[PeerProvider] peer-unavailable for known peer — markStale:",
        peerId,
      );
      useGameStore.getState().markStaleId(peerId);
    });
  }, [peerManager, connectionPhase]);

  // System topology 軸 (Bug 11 plan 候補 (d) transport 対称完成版): peerStatus が
  // disconnected を 5 sec 持続したら NetworkManager.reconnect() で signaling
  // self-recovery を試行。 PeerJS / WS Relay 両 transport で同 API、 transport 抽象
  // 的に呼べる (= 8/5 evening Stage 8-A で WsRelayManager にも reconnect() 追加、
  // instanceof check 廃止で transport 対称性 architecture 的に確立)。
  // 思想 doc: design/network-recovery.md 軸 2 (system topology 軸) + transport 対称性。
  //
  // 設計選択:
  // - 5 sec の grace で短期 flap (= browser tab focus 喪失等) を無視
  // - PeerJS / WS Relay 両 transport 対象 (= NetworkManager union type の全 member が
  //   reconnect() を実装する transport 抽象 contract)
  // - reconnect は instance 内 logic、 caller 側は state を変えない
  // - peerStatus が "open" に復帰したら (e) 経路 (10 sec timeout) もリセットされる
  // - reconnectTriggeredRef を set して Stage 8-C mesh-ish recovery の trigger に使う
  // - 2026-12 (軸 10): PeerJS 側は PeerManager が自分で繋ぎ直しを回す (autoReconnect。
  //   間隔を空けた再試行・応答なしの試行の打ち切り・開通の確かめ)。 ここの呼び出しは
  //   「試行が進んでいることの保証」 で、 進んでいれば何もしない。 WS Relay は従来どおり
  //   ここからの 1 回の呼び出しで繋ぎ直す。
  const reconnectTriggeredRef = useRef(false);
  useEffect(() => {
    if (!peerManager) return;
    if (peerStatus.status !== "disconnected") return;
    const timeoutId = setTimeout(() => {
      // eslint-disable-next-line no-console
      console.log(
        "[PeerProvider] Signaling disconnected 5 sec — attempting reconnect()",
      );
      peerManager.reconnect();
      reconnectTriggeredRef.current = true;
    }, 5000);
    return () => clearTimeout(timeoutId);
  }, [peerManager, peerStatus]);

  // Stage 8-C mesh-ish recovery (= 思想 doc design/network-recovery.md 軸 4「N² でも
  // 良し」 の実装具現化、 既存 mesh-ready stepping stone (network.md L142、
  // messageHandler は「どの peer からの snapshot も受け付ける」 semantics) を migration
  // recovery で初活用):
  //
  // reconnect 試行後の最初の peerStatus = "open" 復帰時に、 過去観察した peer ID list
  // (= peerOrderRef、 ping piggyback で client が adopt + host で connections 変化時に
  // update) の最近 8 個に対して `peerManager.connect(id)` を試行。 post-split で
  // beacon 経由 connection 失敗時の救済経路 (= migration race の特殊 case で beacon
  // dead だが別 peer alive のケースを mesh-ish 試行で発見)。
  //
  // 設計選択:
  // - reconnectTriggeredRef で gate: normal play / 通常 migration では trigger されない、
  //   reconnect 経由の post-split 復帰時のみ実行
  // - 最近 8 個に制限: peerOrderRef は migration 経由で累積するため全試行は爆発、
  //   最近 entry が現在の room participant に該当する確率高
  // - 既存 conns に居ない ID のみ connect: 重複試行を PeerJS 側 race ではなく caller
  //   側で防止
  // - 失敗 (= dead peer ID) は peer-unavailable → onPeerUnavailable callback (Stage 8-A
  //   layer 3) で markStaleId → 既存 cleanup 経路に流れる、 結果 entry 自然 GC
  useEffect(() => {
    if (!peerManager) return;
    if (peerStatus.status !== "open") return;
    if (!reconnectTriggeredRef.current) return;
    reconnectTriggeredRef.current = false;
    const recent = peerOrderRef.current.slice(-8);
    const connectedIds = new Set(peerManager.getConnectedPeerIds());
    const myIdValue = peerManager.id();
    // シグナリングだけが切れて戻った場合 (= ホストとの接続は生きたまま) は star が
    // 無傷なので、 既知 peer への直接接続を増やさない。 この経路は post-split (= ホストを
    // 見失った) の救済用。 シグナリングの繋ぎ直しが成功するようになった (軸 10) ので、
    // ここで絞らないと瞬断のたびに client 同士の接続が増える。
    const hostId = peerManager.getBeaconHolderId();
    if (
      !peerManager.getIsBeaconHolder() &&
      hostId !== undefined &&
      connectedIds.has(hostId)
    ) {
      return;
    }
    for (const id of recent) {
      if (id === myIdValue) continue;
      if (connectedIds.has(id)) continue;
      // eslint-disable-next-line no-console
      console.log(
        "[PeerProvider] mesh-ish recovery — trying connect to known peer:",
        id,
      );
      peerManager.connect(id);
    }
  }, [peerManager, peerStatus]);

  // Escape hatch 軸 (Bug 11 plan 候補 (e)): peerStatus が disconnected/error
  // を 10 sec 持続したら `signalingDead` を立てて SignalingLostOverlay を表示。 sleep-wake /
  // network split で WebSocket 切断後の同 instance 再接続が PeerJS 既知挙動で困難になる
  // ケースの escape hatch。 思想 doc: design/network-recovery.md 軸 2/3 (escape hatch + H3)。
  //
  // false trigger 除外:
  // - `connecting` は起動直後の signaling 接続前なので modal 出さない
  // - `error.type === 'unavailable-id'` は room discovery auto-connect flow の expected
  //   error (PeerManager.ts L74 comment 参照)、 起動時 room 試行で transient に発生
  // - `error.type === 'ws_error' | 'relay_error' | 'config_error'` は WS Relay 系の error
  //   経路で、 既存の Auto-fallback useEffect が transport 切替で吸収する設計。 こちらの
  //   modal trigger 対象から外す
  //
  // 2026-12 (軸 10) で条件を絞った: シグナリングは「新しい相手と引き合わせる窓口」 で、
  // 対戦中のデータは P2P で流れる。 シグナリングが落ちていても相手が生きていれば対戦は
  // 続けられるので、 画面は塞がない (接続パネルの 1 行だけ)。 塞ぐのは
  // 「シグナリングが戻らない かつ 生きている相手が 1 人も居ない」 が続いたときだけ。
  // その間も PeerManager は繋ぎ直しを続け、 戻れば表示は自動で消える。
  const signalingDown =
    peerStatus.status === "disconnected" ||
    (peerStatus.status === "error" &&
      peerStatus.type !== "unavailable-id" &&
      peerStatus.type !== "ws_error" &&
      peerStatus.type !== "relay_error" &&
      peerStatus.type !== "config_error");
  const hasLivePeer = connections.some(
    (c) => c.open && c.id !== roomPeerId && !staleFrozenIds.has(c.id),
  );
  const isolated = signalingDown && !hasLivePeer;
  useEffect(() => {
    const store = useGameStore.getState();
    if (!isolated) {
      store.setSignalingDead(false);
      return;
    }
    const timeoutId = setTimeout(() => {
      logConnectionEvent(
        "overlay",
        everOpenRef.current ? "signaling-lost" : "signaling-unreachable",
      );
      const s = useGameStore.getState();
      s.setSignalingNeverConnected(!everOpenRef.current);
      s.setSignalingDead(true);
    }, SIGNALING_DEAD_DELAY);
    return () => clearTimeout(timeoutId);
  }, [isolated]);

  // Host: proactively broadcast peerList when connections change.
  // Also update peerOrderRef on the host side.
  // biome-ignore lint/correctness/useExhaustiveDependencies: roleVersion forces re-eval on role change
  useEffect(() => {
    if (!peerManager) return;
    if (!peerManager.getIsBeaconHolder()) return;
    if (connectionPhase !== "connected") return;
    const openPeers = connections.filter((c) => c.open).map((c) => c.id);
    peerOrderRef.current = openPeers;
    // Ensure host and all open peers are in joinRegistry (append-only)
    if (appendToJoinRegistry(joinRegistryRef, openPeers, peerManager.id() ?? undefined)) {
      setJoinRegistryVersion((v) => v + 1);
    }
    if (openPeers.length > 0) {
      peerManager.send({ type: "peerList", peers: openPeers, joinRegistry: joinRegistryRef.current });
    }
  }, [connections, peerManager, connectionPhase, roleVersion]);

  // Host: release PeerJS IDs when tab is hidden for >5s.
  // This allows another peer to claim the beacon at la-{roomName}.
  // On tab return, reconnect via Phase 1 (beacon probe). Since Phase 1 uses
  // random IDs for game PM, the host's identity and color are preserved.
  const tabHiddenTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const wasDestroyedByHideRef = useRef(false);
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.hidden) {
        if (peerManager?.getIsBeaconHolder()) {
          tabHiddenTimerRef.current = setTimeout(() => {
            tabHiddenTimerRef.current = undefined;
            wasDestroyedByHideRef.current = true;
            if (beaconRef.current) {
              beaconRef.current.destroy();
              beaconRef.current = null;
            }
            peerManager.destroy();
            setPeerManager(null);
          }, HOST_HIDDEN_GRACE);
        }
      } else {
        if (tabHiddenTimerRef.current != null) {
          // Returned within grace period → cancel
          clearTimeout(tabHiddenTimerRef.current);
          tabHiddenTimerRef.current = undefined;
        } else if (wasDestroyedByHideRef.current) {
          // PeerManager was destroyed while hidden → reconnect via Phase 1.
          // Phase 1 probes the beacon ID; game PM uses the same random localId.
          wasDestroyedByHideRef.current = false;
          setConnectionPhase("trying-host");
        }
        // Stage G: client-side heartbeat grace on tab return.
        // 背景タブでは setInterval が 1Hz にスロットルされ、HEARTBEAT_TIMEOUT
        // (2.5s) を簡単に超えるため lastPingRef を reset して false positive
        // migration を避ける。次の ping が本当に来るか確かめてから判定。
        lastPingRef.current = Date.now();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      clearTimeout(tabHiddenTimerRef.current);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [peerManager]);

  // Host heartbeat: send ping every 3 seconds so clients can detect
  // host disconnection quickly (WebRTC ICE timeout is 30+ seconds).
  // biome-ignore lint/correctness/useExhaustiveDependencies: roleVersion forces re-eval on role change
  useEffect(() => {
    if (!peerManager) return;
    if (connectionPhase !== "connected") return;
    if (!peerManager.getIsBeaconHolder()) return;

    // Include peerOrder on ping so clients keep their election view fresh
    // (≤1s stale) without waiting for the rarer connections-change broadcast.
    const sendPing = () => {
      peerManager.send({ type: "ping", peerOrder: peerOrderRef.current });
    };
    const timer = setInterval(() => {
      // Don't send pings when tab is hidden. Clients will detect heartbeat
      // timeout and trigger host migration automatically.
      if (document.hidden) return;
      sendPing();
    }, HEARTBEAT_INTERVAL);
    // Send first ping immediately
    sendPing();

    return () => clearInterval(timer);
  }, [peerManager, connectionPhase, roleVersion]);

  // Client: detect host disconnect via heartbeat timeout.
  // When no ping is received for HEARTBEAT_TIMEOUT ms, trigger migration.
  const lastPingRef = useRef<number>(0);
  const migrationTriggeredRef = useRef(false);
  const migrationTimerCleanupRef = useRef<(() => void) | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: roleVersion forces re-eval on role change
  useEffect(() => {
    if (!peerManager) return;
    if (connectionPhase !== "connected") return;
    if (peerManager.getIsBeaconHolder()) return;

    // Listen for ping messages to update lastPingRef
    lastPingRef.current = Date.now();
    migrationTriggeredRef.current = false;
    // 今のホストから ping を 1 回でも受けたか。 受けるまでは入室の途中なので、 見張りの
    // 期限は JOIN_TIMEOUT (上の定数の説明)。
    let gotFirstPing = false;

    peerManager.onMessage("heartbeat", (senderId, msg) => {
      if (!isPingMessage(msg)) return;
      lastPingRef.current = Date.now();
      gotFirstPing = true;
      // 見張りの掛け直し: migration で「新しいホストを待つ」 に入った後、 そのホストから
      // ping が届いたら migration は終わり。 ここで戻さないと見張りが止まったままになり、
      // 次にホストが抜けたときに気づけない (ホスト不在のまま取り残される)。
      if (
        migrationTriggeredRef.current &&
        senderId === peerManager.getBeaconHolderId()
      ) {
        // eslint-disable-next-line no-console
        console.log("[PeerProvider] New host is alive:", senderId, "— watchdog re-armed");
        logConnectionEvent("migration", `new host alive ${senderId}`);
        migrationTriggeredRef.current = false;
        // 「選ばれたホストが繋いで来なければ入口を探し直す」 の待ちも、 ここで役目を終える。
        // 残しておくと、 この後すぐ次の migration が始まったときに古い待ちが割り込む。
        migrationTimerCleanupRef.current?.();
        migrationTimerCleanupRef.current = null;
      }
      // Adopt host's latest peerOrder so all clients run the next migration
      // election on an identical list. Matches the existing peerList handler:
      // peers array = host's non-self connected peers (self IS included here
      // from the host's view), so candidates[0] === peerManager.id() still
      // elects the oldest client correctly.
      if (Array.isArray(msg.peerOrder)) {
        peerOrderRef.current = [...msg.peerOrder];
      }
    });

    // Handle redirect from host during gameplay (dual-host demotion).
    // When our host demotes, it sends redirect to all clients.
    peerManager.onMessage("game_redirect", (_senderId, msg) => {
      if (isRedirectMessage(msg)) {
        const newHostId = msg.hostId;
        // eslint-disable-next-line no-console
        console.log("[PeerProvider] Host redirected us to:", newHostId);
        migrationTriggeredRef.current = true;

        const oldHostId = peerManager.getBeaconHolderId();
        if (oldHostId) peerManager.disconnectPeer(oldHostId);

        peerManager.clearBeaconHolder();
        peerManager.setBeaconHolderId(newHostId);
        peerManager.connect(newHostId);
        lastPingRef.current = Date.now(); // reset heartbeat for new host
        gotFirstPing = false; // 新しいホストとの接続はこれから = 入室の期限で待つ
        migrationTriggeredRef.current = false;
        // 行き先が名指しで決まったので、 「選ばれたホストを待つ」 の待ちは要らない。
        // 残すと 10 秒後に入口を探し直し、 繋がっているホストに繋ぎ直すことになる。
        migrationTimerCleanupRef.current?.();
        migrationTimerCleanupRef.current = null;
      }
    });

    // Assume the host role: clear old state, set as host, register handlers,
    // rewrite Lighthouse ownership to self, normalize peerOrderRef (drop self),
    // and notify React via roleVersion so role-dependent effects re-evaluate.
    // This is the SINGLE source of truth for LH ownership takeover — the
    // RelativisticGame init effect intentionally does not duplicate it. The
    // synchronous setPlayers here closes the LH-silent window: the next RAF
    // tick of useGameLoop sees lh.ownerId === myId immediately.
    const assumeHostRole = () => {
      peerManager.clearBeaconHolder();
      peerManager.setAsBeaconHolder();
      registerStandardHandlers(peerManager);
      const newHostId = peerManager.id();
      if (newHostId) {
        // Host's peerOrder is canonically the non-self peers, but we may have
        // inherited a list including self from the previous host's last ping.
        // Filter eagerly so the first ping we send out has correct shape (the
        // connections useEffect will replace it on next React tick anyway).
        peerOrderRef.current = peerOrderRef.current.filter(
          (id) => id !== newHostId,
        );
        transferLighthouseOwnership(newHostId);
      }
      // Stage 9 root cause cleanup (= 2026-05-05 evening): host 化時に roomPeerId
      // (= la-{room}) entry を必ず cleanup。 client phase で pm.connect(roomPeerId)
      // 後 redirect 経由ではなく heartbeat timeout / becomeSoloHost で host 化した
      // 場合、 conns Map に roomPeerId 残骸が残り HUD「接続中の相手」 で「接続準備
      // 中/失敗」 赤表示として観察される。 既存 followRedirect / attemptBeaconFallback
      // の局所 cleanup と整合、 assumeHostRole が「host 化の single source of truth」
      // という plan 2026-04-19 design 思想と一致する根本治療。 disconnectPeer は冪等
      // (= 該当 conn 不在なら no-op) なので副作用なし。
      peerManager.disconnectPeer(roomPeerId);
      setRoleVersion((v) => v + 1);
    };

    const becomeSoloHost = () => {
      // eslint-disable-next-line no-console
      console.log("[PeerProvider] Becoming solo host (no peers reachable)");
      assumeHostRole();
    };

    // Helper: try to discover the real host via beacon redirect.
    // Falls back to becomeSoloHost if beacon is unreachable.
    const attemptBeaconFallback = () => {
      if (activeTransport !== "peerjs") {
        becomeSoloHost();
        return;
      }
      // eslint-disable-next-line no-console
      console.log("[PeerProvider] Attempting beacon fallback via", roomPeerId);
      peerManager.clearBeaconHolder();
      peerManager.setBeaconHolderId(roomPeerId);
      peerManager.connect(roomPeerId);

      // Listen for redirect from beacon
      peerManager.onMessage("beacon_fallback", (_senderId, msg) => {
        if (isRedirectMessage(msg)) {
          const realHostId = msg.hostId;
          // eslint-disable-next-line no-console
          console.log("[PeerProvider] Beacon fallback → real host:", realHostId);
          clearTimeout(beaconTimer);
          peerManager.disconnectPeer(roomPeerId);
          peerManager.setBeaconHolderId(realHostId);
          peerManager.connect(realHostId);
          peerManager.offMessage("beacon_fallback");
          // Re-run heartbeat effect so the timer and migrationTriggeredRef
          // reset for the new host. Without this the watchdog stays dead and
          // a stale redirect leaves us stuck as client with a ghost peer.
          setRoleVersion((v) => v + 1);
        }
      });

      // If beacon doesn't respond in time, become solo host
      const beaconTimer = setTimeout(() => {
        // eslint-disable-next-line no-console
        console.log("[PeerProvider] Beacon fallback timeout — becoming solo host");
        peerManager.offMessage("beacon_fallback");
        peerManager.disconnectPeer(roomPeerId);
        becomeSoloHost();
      }, BEACON_TIMEOUT);

      // Track for cleanup
      const prevCleanup = migrationTimerCleanupRef.current;
      migrationTimerCleanupRef.current = () => {
        prevCleanup?.();
        clearTimeout(beaconTimer);
      };
    };

    const timer = setInterval(() => {
      if (migrationTriggeredRef.current) return;
      const elapsed = Date.now() - lastPingRef.current;
      if (elapsed < (gotFirstPing ? HEARTBEAT_TIMEOUT : JOIN_TIMEOUT)) return;

      // Host heartbeat timeout — trigger migration.
      // 見張り (この interval) は止めない: 「新しいホストを待つ」 の後にそのホストから
      // ping が届けば、 上の heartbeat handler が migrationTriggeredRef を戻して見張りを
      // 掛け直す。 それ以外の出口 (自分がホストになる・入口を探し直す) は roleVersion が
      // 変わって effect ごと作り直される。
      migrationTriggeredRef.current = true;
      logConnectionEvent(
        "migration",
        gotFirstPing ? "host heartbeat timeout" : "join timeout (no ping from host yet)",
      );

      // Clean up stale connection to old host
      const oldHostId = peerManager.getBeaconHolderId();
      if (oldHostId && "disconnectPeer" in peerManager) {
        (peerManager as PeerManager<Message>).disconnectPeer(oldHostId);
      }

      const candidates = peerOrderRef.current.filter(
        (id) => id !== oldHostId,
      );

      // eslint-disable-next-line no-console
      console.log(
        "[PeerProvider] Host heartbeat timeout. Candidates:",
        candidates,
        "My ID:",
        peerManager.id(),
      );

      const newHostId = candidates[0]; // first in join order = oldest client

      if (!newHostId) {
        // If we have no open peer connections besides the dead host/beacon,
        // we're alone — no elected peer to wait for and beacon fallback would
        // only chase stale redirects. Go solo directly. Otherwise the beacon
        // is still our best shot at discovering a real host outside
        // peerOrderRef.
        const openConns = peerManager
          .getConnectedPeerIds()
          .filter((id) => id !== oldHostId && id !== roomPeerId);
        if (openConns.length === 0) {
          // eslint-disable-next-line no-console
          console.log(
            "[PeerProvider] No candidates and no other peers — becoming solo host",
          );
          becomeSoloHost();
          return;
        }
        attemptBeaconFallback();
        return;
      }

      if (newHostId === peerManager.id()) {
        // I am the new host
        // eslint-disable-next-line no-console
        console.log(
          "[PeerProvider] I am the new host. Connecting to peers...",
        );
        assumeHostRole();

        if (activeTransport === "peerjs") {
          // Connect to all remaining peers (still registered on PeerServer)
          for (const peerId of candidates) {
            if (peerId !== peerManager.id()) {
              peerManager.connect(peerId);
            }
          }
        } else if (activeTransport === "wsrelay") {
          (peerManager as WsRelayManager<Message>).promoteToBeaconHolder();
        }
      } else {
        // I am NOT the new host — wait for new host to connect
        // eslint-disable-next-line no-console
        console.log("[PeerProvider] Waiting for new host:", newHostId);
        peerManager.clearBeaconHolder();
        peerManager.setBeaconHolderId(newHostId);

        if (activeTransport === "wsrelay") {
          setTimeout(() => {
            (peerManager as WsRelayManager<Message>).connect(newHostId);
          }, 500);
        }

        // Timeout: if elected host never connects, fall back to beacon discovery
        const electedHostTimer = setTimeout(() => {
          // Check if we got a connection from the elected host
          const conns = peerManager.getConnectedPeerIds();
          if (conns.includes(newHostId)) return; // connected — no action
          // eslint-disable-next-line no-console
          console.log("[PeerProvider] Elected host", newHostId, "did not connect — beacon fallback");
          peerManager.disconnectPeer(newHostId);
          attemptBeaconFallback();
        }, ELECTED_HOST_TIMEOUT);

        // Clean up timer if the effect is re-run
        migrationTimerCleanupRef.current = () => clearTimeout(electedHostTimer);
      }
    }, 1000); // Check every second

    return () => {
      clearInterval(timer);
      peerManager.offMessage("heartbeat");
      peerManager.offMessage("game_redirect");
      peerManager.offMessage("beacon_fallback");
      migrationTimerCleanupRef.current?.();
      migrationTimerCleanupRef.current = null;
    };
  }, [peerManager, connectionPhase, activeTransport, roomPeerId, roleVersion]);

  // Stage 1.5 (2026-04-21): Peer-contributive periodic snapshot (pseudo-mesh semantics).
  //
  // 思想: 頻度で通信形態の semantics を分ける。
  //   - phaseSpace / kill / respawn (高頻度 ~125Hz / sparse events): owner-authoritative で
  //     star 経由 (BH relay)。order/latency sensitive。
  //   - snapshot (低頻度 0.2Hz): 全 peer が貢献する reconciliation channel。各 peer が
  //     自分の局所観測から snapshot を送信、BH が union-merge して enriched snapshot を
  //     全 peer に再配信 (*) → missed event が「別 peer の観測にはあった」場合に自動救済。
  //
  // (*) client A のときは send() の宛先 = conns = {BH} のみ。BH は受信を applySnapshot で
  //     merge (既存 isMigrationPath 分岐)。次の BH の 5s tick で merge 済 state から build
  //     した snapshot を全 client に送信。client は BH の enriched snapshot を merge。
  //     伝播最大 10s (A が BH の fire 直後に送ったケース)、平均 5s。
  //
  // Stage 1 (BH 独り舞台) からの変更: `getIsBeaconHolder()` guard を撤去。全 peer が送信。
  //
  // 対称性: A の局所観測 (例: A が目撃した kill) が BH に missed されていても A → BH で
  // 流入、BH の merged snapshot 経由で C にも到達。BH 単独視点依存が解消。
  // 効率性: BH 帯域は O(N) 維持 (受信 +N-1/5s、送信は従来通り N-1/5s)。mesh 化の O(N²)
  // にはならない。client 側帯域: 送信 +1/5s (無視できる)。
  // 堅牢性: BH が kill/respawn を取り逃した state を各 peer の snapshot から自動復元。
  // 真の BH downtime resilience (BH 停止中の reconciliation 継続) は full mesh が必要で
  // defer。現スケール (2-4 peer) では BH tab-hidden 時の HOST_HIDDEN_GRACE + migration で
  // 実用充分。
  //
  // Trigger set: 従来 (a) dropped respawn → ghost stuck (B'), (b) dropped intro, (c) missed
  // kill → score drift, (d) migration race に加え、(e) BH 視点で観測されていない event の
  // 他 peer からの回復 を獲得。
  //
  // biome-ignore lint/correctness/useExhaustiveDependencies: roleVersion forces re-eval on role change
  useEffect(() => {
    if (!peerManager) return;
    if (!myId) return;
    if (connectionPhase !== "connected") return;
    // Stage 1.5: BH-only guard を撤去。client も含め全 peer が snapshot を送信する。
    // BH: conns = 全 client → enriched snapshot を全員に配信
    // client: conns = {BH} → 自分の局所観測を BH に寄せて merge してもらう

    const timer = setInterval(() => {
      // 他 peer 0 人なら送信する意味無し (自分に送信されない実装だが無駄な buildSnapshot
      // 呼び出しを避ける)。la-{roomName} beacon peer のみの場合 (実質 solo) も skip。
      const connected = peerManager.getConnectedPeerIds();
      const realPeers = connected.filter((id) => id !== roomPeerId);
      if (realPeers.length === 0) return;
      // isBeaconHolder を明示的に渡す: BH だけが LH ownerId を自分に rewrite する権利を持つ。
      // client が BH の権限を主張するフェイクを送ると BH 側 merge で LH 所有権が汚染される
      // (BH の LH AI が沈黙する catastrophic bug)。tick ごとに imperative flag を見る。
      const isBH = peerManager.getIsBeaconHolder();
      peerManager.send(buildSnapshot(myId, isBH));
    }, SNAPSHOT_BROADCAST_INTERVAL_MS);

    return () => clearInterval(timer);
  }, [peerManager, myId, connectionPhase, roomPeerId, roleVersion]);

  // WS Relay: register host_closed handler for migration peer list
  useEffect(() => {
    if (activeTransport !== "wsrelay") return;
    if (!peerManager) return;
    if (!(peerManager instanceof WsRelayManager)) return;

    peerManager.onHostClosed((survivingPeers) => {
      // Update peerOrderRef with the surviving peers from server
      peerOrderRef.current = survivingPeers;
    });
  }, [activeTransport, peerManager]);

  // Beacon: acquire/re-acquire la-{roomName} as a discovery-only peer.
  // New clients connecting to the beacon are redirected to the actual host.
  // Skipped if Phase 1 already created the beacon (beaconRef.current != null).
  // biome-ignore lint/correctness/useExhaustiveDependencies: roleVersion forces re-eval on role change
  useEffect(() => {
    if (activeTransport !== "peerjs") return;
    if (!peerManager) return;
    if (!peerManager.getIsBeaconHolder()) return;
    if (!myId) return;
    if (beaconRef.current) return; // Beacon already held (from Phase 1 or previous run)
    if (connectionPhase !== "connected") return;

    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout>;
    let beaconFailCount = 0;
    let cancelDiscovery: (() => void) | null = null;
    const actualHostId = myId;

    // When beacon acquisition fails repeatedly, another host exists.
    // Demote self: discover real host via beacon, redirect own clients, reconnect.
    const demoteToClient = () => {
      if (cancelled) return;
      // eslint-disable-next-line no-console
      console.log(
        "[PeerProvider] Beacon contention detected — demoting to client",
      );
      cancelDiscovery = discoverBeaconHolder({
        roomPeerId,
        options: buildPeerOptionsFromEnv(dynamicIceServers),
        timeoutMs: 8000,
        onResult: (realHostId) => {
          cancelDiscovery = null;
          if (cancelled) return;
          // eslint-disable-next-line no-console
          console.log(
            "[PeerProvider] Demotion: real host is",
            realHostId,
            "— redirecting clients",
          );
          performDemotion(peerManager, realHostId, () =>
            setRoleVersion((v) => v + 1),
          );
        },
        onInconclusive: () => {
          cancelDiscovery = null;
          if (cancelled) return;
          // Beacon unreachable (may have crashed) — stay as host
          // eslint-disable-next-line no-console
          console.log(
            "[PeerProvider] Beacon unreachable during demotion — staying as host",
          );
          beaconFailCount = 0;
          retryTimer = setTimeout(tryBeacon, 3000);
        },
      });
    };

    // 取得の途中 (まだ beaconRef に入っていない) の beacon。 cleanup で閉じるために持つ。
    let pendingBeacon: PeerManager<Message> | null = null;

    const tryBeacon = () => {
      if (cancelled) return;
      const opts = buildPeerOptionsFromEnv(dynamicIceServers);
      // autoReconnect: 入口の接続もシグナリングが切れたら自分で繋ぎ直す。 これが無いと、
      // 一度切れた後は部屋に新しい人が入れなくなる。
      const beacon = new PeerManager<Message>(roomPeerId, opts, {
        autoReconnect: true,
        label: "beacon",
      });
      pendingBeacon = beacon;
      let acquired = false;

      beacon.onPeerStatusChange((status) => {
        if (cancelled) {
          beacon.destroy();
          return;
        }
        if (status.status === "open") {
          if (acquired) return; // 繋がり直しただけ
          acquired = true;
          pendingBeacon = null;
          beaconFailCount = 0;
          // eslint-disable-next-line no-console
          console.log("[PeerProvider] Beacon acquired:", roomPeerId, "→ redirecting to", actualHostId);
          beaconRef.current = beacon;

          // When a new client connects, send redirect
          beacon.onConnectionChange((conns) => {
            for (const conn of conns) {
              if (conn.open) {
                beacon.sendTo(conn.id, {
                  type: "redirect",
                  hostId: actualHostId,
                });
              }
            }
          });
        } else if (status.status === "error" && status.type === "unavailable-id") {
          // 取得の失敗、 または取得済みの入口をシグナリング断の間に別のホストに取られた。
          // どちらも同じ扱い: 手放して再取得を試み、 続けて取れなければ降格を検討する。
          if (pendingBeacon === beacon) pendingBeacon = null;
          if (beaconRef.current === beacon) beaconRef.current = null;
          beacon.destroy();
          beaconFailCount++;
          if (!cancelled) {
            if (beaconFailCount >= MAX_BEACON_RETRIES) {
              // If no peers are connected, the beacon is likely stale from a
              // dead previous host rather than contended with a live one.
              // Demoting to client would only connect us to a ghost. Stay
              // solo and keep retrying with a longer backoff until the
              // beacon is released or a real peer appears.
              const openPeers = peerManager.getConnectedPeerIds();
              if (openPeers.length === 0) {
                // eslint-disable-next-line no-console
                console.log(
                  "[PeerProvider] Beacon unavailable but no peers connected — staying as solo host, long backoff retry",
                );
                beaconFailCount = 0;
                retryTimer = setTimeout(tryBeacon, 10000);
              } else {
                // A live host actually holds the beacon — demote self
                demoteToClient();
              }
            } else {
              retryTimer = setTimeout(tryBeacon, 3000);
            }
          }
        }
      });
    };

    tryBeacon();

    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
      if (pendingBeacon) {
        pendingBeacon.destroy();
        pendingBeacon = null;
      }
      if (beaconRef.current) {
        beaconRef.current.destroy();
        beaconRef.current = null;
      }
      cancelDiscovery?.();
      cancelDiscovery = null;
    };
  }, [activeTransport, peerManager, myId, roomPeerId, connectionPhase, dynamicIceServers, roleVersion]);

  // Stage 2 (2026-04-21): Host self-verification probe (症状 1 = host split 対策).
  //
  // 真因: beacon 獲得は set-and-forget。tab-hidden 復帰の ~1s 窓で PeerServer が旧
  // BH を release → 新 BH が `la-{roomName}` claim → 旧 BH が tab 復帰で Phase 1 から
  // 再取得成功 (PeerServer race で 2 者が claim) → 両者が自分を BH と認識 → split。
  // 既存 `demoteToClient` は beacon claim 失敗時にしか発火せず、claim 成功後の split は
  // 検出されない (passive)。Stage 2 は能動的に「現時点で誰が真の BH か」を別経路で verify。
  //
  // 動作: `discoverBeaconHolder` helper で la-{roomName} に probe 接続、beacon から
  // の redirect を受信。
  //   - redirect.hostId === myId → legit BH (自分自身の beacon が応答)
  //   - redirect.hostId !== myId → split 確定 → performDemotion で末端処理
  //   - timeout (8s) → verification 不可、assume OK で打ち切り (transient 障害で false-
  //     positive demote すると逆 split 誘発するため conservative)
  //
  // Trigger 設計:
  //   - 主 (visibility → visible): 症状 1 の race が起きる唯一のタイミング = tab-hidden
  //     復帰。visibility をトリガーにすれば split 発生から数秒で検出。
  //   - 副 (30s interval): network blip 等 visibility に乗らない経路の安全網。
  //   - 初期 (effect mount): tab 復帰→Phase 1 再起動→effect mount の順序で visibility
  //     event を取り逃すため、mount 直後に 1 回走らせる。
  //
  // Edge cases (plan §Stage 2 設計 `Edge case`):
  //   (1) probe が自分自身の beacon に接続: redirect.hostId === myId で OK 判定
  //   (2) probe 中に role 変化: cancelled flag + cancelProbe で in-flight probe 中断
  //   (3) probe 中に tab hidden: HOST_HIDDEN_GRACE で peerManager destroy → cleanup
  //   (4) WS Relay mode: beacon pattern 不使用、effect 全体 skip
  //   (5) solo host: probe は走るが self-redirect で OK 判定 (1 client 追加時 split
  //       耐性を持つため対称的)
  //   (6) PeerServer 不到達: timeout → assume OK で続行 (false-positive 回避)
  //   (7) 同時 2 probe: `if (cancelProbe) return;` で dedup (in-flight フラグ兼用)
  //   (8) probe PM の late callback による他 probe 誤爆: `discoverBeaconHolder` 内部の
  //       `done` flag で one-shot 保証
  //
  // test 戦略: WebRTC 接続絡みで unit test 困難 → odakin 実機検証。
  //
  // biome-ignore lint/correctness/useExhaustiveDependencies: roleVersion forces re-eval on role change
  useEffect(() => {
    if (activeTransport !== "peerjs") return;
    if (!peerManager) return;
    if (!myId) return;
    if (connectionPhase !== "connected") return;
    if (!peerManager.getIsBeaconHolder()) return;

    let cancelled = false;
    let cancelProbe: (() => void) | null = null;

    const runProbe = () => {
      if (cancelled) return;
      if (document.hidden) return; // hidden 中 probe は無駄
      if (cancelProbe) return; // 並行 probe 防止
      if (!peerManager.getIsBeaconHolder()) return; // role 変化時 skip

      cancelProbe = discoverBeaconHolder({
        roomPeerId,
        options: buildPeerOptionsFromEnv(dynamicIceServers),
        timeoutMs: HOST_SELF_VERIFY_TIMEOUT_MS,
        probeIdPrefix: "probe-",
        onResult: (realHostId) => {
          cancelProbe = null;
          if (cancelled) return;
          if (!peerManager.getIsBeaconHolder()) return; // mid-probe で role 変化
          if (realHostId === myId) return; // legit BH — verified

          // eslint-disable-next-line no-console
          console.log(
            "[PeerProvider] Host split detected — real BH:",
            realHostId,
            "— demoting self",
          );
          performDemotion(peerManager, realHostId, () =>
            setRoleVersion((v) => v + 1),
          );
        },
        onInconclusive: () => {
          cancelProbe = null;
          // eslint-disable-next-line no-console
          console.log("[PeerProvider] Self-verify probe inconclusive — assume OK");
        },
      });
    };

    const handleVisibilityChange = () => {
      if (!document.hidden) runProbe();
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    const backupTimer = setInterval(runProbe, HOST_SELF_VERIFY_BACKUP_MS);

    // Initial probe on effect mount (主 bug fix): tab-hidden 復帰の本命シナリオで、
    // HOST_HIDDEN_GRACE が peerManager destroy → Stage 2 effect cleanup (listener 撤去)
    // → visibilitychange(visible) が listener 不在時に発火 → Phase 1 が新 peerManager を
    // setState → ここで effect mount、という順序のため **復帰時の visibility event を
    // 取り逃している**。mount 時点で一回 probe を走らせれば、Phase 1 が race に勝って
    // split を作り出した状況を即検出できる。既存 visibility trigger は 2 回目以降の
    // hide/show で活きる。backup timer は network blip 等 visibility に乗らない経路用。
    runProbe();

    return () => {
      cancelled = true;
      clearInterval(backupTimer);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      cancelProbe?.();
      cancelProbe = null;
    };
  }, [
    activeTransport,
    peerManager,
    myId,
    roomPeerId,
    connectionPhase,
    dynamicIceServers,
    roleVersion,
  ]);

  // Derived from peerManager.getIsBeaconHolder(), recomputed when roleVersion changes.
  // Exposed in context so consumers can react to role changes without accessing
  // the mutable peerManager method directly.
  // biome-ignore lint/correctness/useExhaustiveDependencies: roleVersion tracks role changes
  const isHost = useMemo(() => peerManager?.getIsBeaconHolder() ?? false, [peerManager, roleVersion]);

  return (
    <PeerContext.Provider
      value={{
        peerManager,
        connections,
        myId,
        peerStatus,
        networkingEnv,
        activeTransport,
        availableTransports,
        autoFallbackTriggered,
        connectionPhase,
        roomName,
        isHost,
        getPlayerColor,
        joinRegistryVersion,
        setActiveTransport,
      }}
    >
      {children}
    </PeerContext.Provider>
  );
};
