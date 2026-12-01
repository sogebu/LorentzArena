import { create } from "zustand";
import {
  ENERGY_MAX,
  HIT_DEBRIS_COLOR,
  INVINCIBILITY_DURATION,
  MAX_DEBRIS,
  MAX_FROZEN_WORLDLINES,
  MAX_HIT_LOG,
  MAX_KILL_LOG,
  MAX_PENDING_SPAWN_EVENTS,
  MAX_RESPAWN_LOG,
  MAX_WORLDLINE_HISTORY,
  POST_HIT_IFRAME_MS,
} from "../components/game/constants";
import {
  generateExplosionParticles,
  generateHitParticles,
} from "../components/game/debris";
import { mixColors } from "../components/game/threeCache";
import { nextFrozenId } from "../components/game/worldLineGap";
import {
  isLighthouse,
  LIGHTHOUSE_DISPLAY_NAME,
} from "../components/game/lighthouse";
import type {
  DebrisRecord,
  FrozenWorldLine,
  HitEventRecord,
  KillEventRecord,
  KillNotification3D,
  Laser,
  PendingSpawnEvent,
  RelativisticPlayer,
  RespawnEventRecord,
  SpawnEffect,
} from "../components/game/types";
import {
  appendWorldLine,
  createPhaseSpace,
  createVector3,
  createVector4,
  createWorldLine,
  type PhaseSpace,
  type Vector3,
  vector3Zero,
} from "../physics";

// ---------------------------------------------------------------------------
// Store types
// ---------------------------------------------------------------------------

type PlayersUpdater = (
  prev: Map<string, RelativisticPlayer>,
) => Map<string, RelativisticPlayer>;
type LasersUpdater = (prev: Laser[]) => Laser[];
type SpawnsUpdater = (prev: SpawnEffect[]) => SpawnEffect[];

/**
 * 機体形状 (hull / 武装の見た目のみ。操作系は controlScheme で別軸)。
 * - 'classic': 六角プリズム + 4 RCS + 砲塔
 * - 'shooter': ロケット teardrop body (RocketShipRenderer)
 * - 'jellyfish': 半透明 dome + Verlet rope 触手
 *
 * UI dropdown は Lobby (タイトル画面) + ControlPanel (in-arena) の 2 段 dropdown
 * として復活 (2026-05-02)。 URL hash `#ship=shooter` / `#ship=jellyfish` も併存。
 */
export type ViewMode = "classic" | "shooter" | "jellyfish";

const VIEW_MODE_LS_KEY = "la-view-mode";
const VIEW_MODE_VALUES: readonly ViewMode[] = [
  "classic",
  "shooter",
  "jellyfish",
];

const loadViewMode = (): ViewMode => {
  if (typeof localStorage === "undefined") return "jellyfish";
  const v = localStorage.getItem(VIEW_MODE_LS_KEY);
  return (VIEW_MODE_VALUES as readonly string[]).includes(v ?? "")
    ? (v as ViewMode)
    : "jellyfish";
};
const saveViewMode = (mode: ViewMode) => {
  if (typeof localStorage !== "undefined")
    localStorage.setItem(VIEW_MODE_LS_KEY, mode);
};

/**
 * 操作系 (control scheme)。viewMode (機体形状) と直交軸。
 *
 * - 'legacy_classic' (default): 旧 classic 挙動 = camera が heading に追従、機体本体が
 *   heading 方向に回り、WASD は機体相対 thrust (前後左右)、矢印 ←/→ で heading 連続旋回、
 *   ↑/↓ で camera pitch
 * - 'legacy_shooter': twin-stick = PC 2 軸独立 / mobile 1 軸縮退。
 *   WASD = 画面相対の進みたい方向 thrust (heading 不変)、PC 矢印 ←/→ で heading 旋回 (= 砲身/aim、
 *   機体本体の向き)、 PC Shift+矢印 ←/→ で camera yaw を機体周りに回転 (free-look)。 mobile では
 *   1-finger swipe で 2 軸独立は不可のため、 swipe ←→ は **heading + camera を一体回転** (= 1 軸
 *   縮退、 機体追従と挙動同一に degenerate、 aim 優先で camera を heading に lock)。 機体は
 *   heading に追従して回る。 旧仕様 (~ 2026-05-04 まで) は WASD で heading 即時スナップしていたが、
 *   aim と move を独立させたい UX 意図と合わず撤廃
 * - 'modern': 71e5788 で導入した統一操作系 = camera world basis 固定 (cameraYaw=0)、
 *   WASD は world basis thrust (heading 不変)、矢印 ←/→ で heading 旋回 (砲身/aim のみ)、
 *   機体本体は world basis 固定で砲塔のみ heading 追従
 *
 * UI dropdown は Lobby (タイトル画面) + ControlPanel (in-arena) の 2 段 dropdown
 * として復活 (2026-05-02)。 URL hash `#controls=modern` / `#controls=legacy_shooter` も併存。
 */
export type ControlScheme = "legacy_classic" | "legacy_shooter" | "modern";

const CONTROL_SCHEME_LS_KEY = "la-control-scheme";
const CONTROL_SCHEME_VALUES: readonly ControlScheme[] = [
  "legacy_classic",
  "legacy_shooter",
  "modern",
];

const loadControlScheme = (): ControlScheme => {
  if (typeof localStorage === "undefined") return "legacy_classic";
  const v = localStorage.getItem(CONTROL_SCHEME_LS_KEY);
  return (CONTROL_SCHEME_VALUES as readonly string[]).includes(v ?? "")
    ? (v as ControlScheme)
    : "legacy_classic";
};
const saveControlScheme = (scheme: ControlScheme) => {
  if (typeof localStorage !== "undefined")
    localStorage.setItem(CONTROL_SCHEME_LS_KEY, scheme);
};

/**
 * アリーナ境界の挙動 (plans/2026-04-27-pbc-torus.md)。
 *
 * - 'open_cylinder' (default): 視覚ガイドのみの円柱、 物理的な閉じ込めなし、
 *   プレイヤーはどこまでも飛んでいける。 元の ArenaRenderer (= 2026-04-28 以前の
 *   default に戻した: PBC torus は新 client 永遠凍結等の派生 bug が複数あり一旦保留)。
 * - 'torus': PBC = 周期的境界条件。 アリーナは正方形 `[-L, L]²` のトーラス、
 *   プレイヤーが境界を超えると反対側から出現、 距離計算 (hit detection / 過去光円錐) も
 *   最短画像。 視覚は正方形枠 (= `arenaWallsVisible=true` の時のみ表示)。
 *
 * UI dropdown は撤去 (隠しオプション)。 切替は URL hash `#boundary=torus`。
 */
export type BoundaryMode = "torus" | "open_cylinder";

const BOUNDARY_MODE_LS_KEY = "la-boundary-mode";
const BOUNDARY_MODE_VALUES: readonly BoundaryMode[] = [
  "torus",
  "open_cylinder",
];

const loadBoundaryMode = (): BoundaryMode => {
  if (typeof localStorage === "undefined") return "open_cylinder";
  const v = localStorage.getItem(BOUNDARY_MODE_LS_KEY);
  return (BOUNDARY_MODE_VALUES as readonly string[]).includes(v ?? "")
    ? (v as BoundaryMode)
    : "open_cylinder";
};
const saveBoundaryMode = (mode: BoundaryMode) => {
  if (typeof localStorage !== "undefined")
    localStorage.setItem(BOUNDARY_MODE_LS_KEY, mode);
};

/**
 * Torus PBC の正方形枠 (SquareArenaRenderer) を視覚表示するか。 default false
 * (= 完全非表示)、 物理 PBC は引き続き有効。 オプション保持目的の隠しフラグで、
 * 切替は URL hash `#walls=show` または LS 直接編集。
 */
const ARENA_WALLS_LS_KEY = "la-arena-walls-visible";
const loadArenaWallsVisible = (): boolean => {
  if (typeof localStorage === "undefined") return false;
  return localStorage.getItem(ARENA_WALLS_LS_KEY) === "1";
};
const saveArenaWallsVisible = (v: boolean) => {
  if (typeof localStorage !== "undefined")
    localStorage.setItem(ARENA_WALLS_LS_KEY, v ? "1" : "0");
};

/**
 * `boundaryMode === "open_cylinder"` 時の視覚 shape:
 * - 'square' (default): SquareArenaRenderer (= 正四角柱、 旧円柱と光円錐がどちらも円形で
 *   「壁の裏に居る」 感が出にくい問題への対応、 2026-04-28 から default)
 * - 'cylinder': CylinderArenaRenderer (= 旧円柱、 隠しオプションとして保持)
 *
 * `boundaryMode === "torus"` 時は無視 (常に SquareArenaRenderer)。
 * 切替は URL hash `#shape=cylinder` / `#shape=square`。
 */
export type OpenCylinderShape = "square" | "cylinder";

const OPEN_CYLINDER_SHAPE_LS_KEY = "la-open-cylinder-shape";
const OPEN_CYLINDER_SHAPE_VALUES: readonly OpenCylinderShape[] = [
  "square",
  "cylinder",
];

const loadOpenCylinderShape = (): OpenCylinderShape => {
  if (typeof localStorage === "undefined") return "square";
  const v = localStorage.getItem(OPEN_CYLINDER_SHAPE_LS_KEY);
  return (OPEN_CYLINDER_SHAPE_VALUES as readonly string[]).includes(v ?? "")
    ? (v as OpenCylinderShape)
    : "square";
};
const saveOpenCylinderShape = (v: OpenCylinderShape) => {
  if (typeof localStorage !== "undefined")
    localStorage.setItem(OPEN_CYLINDER_SHAPE_LS_KEY, v);
};

export interface GameState {
  // --- Reactive state (components subscribe via selectors) ---
  players: Map<string, RelativisticPlayer>;
  lasers: Laser[];
  scores: Record<string, number>;
  spawns: SpawnEffect[];
  frozenWorldLines: FrozenWorldLine[];
  debrisRecords: DebrisRecord[];
  killNotification: KillNotification3D | null;
  /**
   * 自機 ghost camera の動的 phaseSpace。 自機死亡中、 useGameLoop の dead branch で
   * 生存時物理 (`processPlayerPhysics`) を流用して update される (= 自機入力の thrust /
   * heading / friction / energy で動く、 ローカルのみ更新・ network 非送信)。
   *
   * **設計** (= 2026-05-04 plan: mydeathevent-decomposition): 旧 `myDeathEvent`
   * (= 静的 death meta `{pos, u, heading}` + 動的 ghost を複合した型) を分解した結果、
   * 動的 ghost のみが explicit state として残る (= 静的 meta は `players.get(myId).
   * phaseSpace` から derive、 applyKill で死亡時刻凍結保持されるため自動同期)。
   *
   * **lazy init**: handleKill で自機 victim 時 `victim.phaseSpace` で初期化されるが、
   * 別経路 (= snapshot 流入 + handleKill guard early return race 等) では未 init で
   * isDead=true 遷移し得る。 useGameLoop dead branch が `myGhostPhaseSpace ??
   * freshMe.phaseSpace` で fallback 初期化、 「set 漏れ」 が原理的に発生しない設計。
   * 詳細: plan §2 「set 漏れが原理的に消える理由」。
   */
  myGhostPhaseSpace: PhaseSpace | null;
  /**
   * 自機が他機の未来光円錐内に居て因果律保持のため freeze 中かどうか。 useGameLoop の
   * `checkCausalFreeze` 結果が変化した tick で update される。 UI overlay (= 「因果律凍結 /
   * Causal Freeze」 表示) が subscribe する。
   */
  causallyFrozen: boolean;
  /**
   * 自機の Rule B 因果律ジャンプが現在 fire 可能な状態か (= 自機が peer の過去光円錐内
   * → forward jump 中)。 useGameLoop の alive 自機 Rule B branch で `lambda > 0` 時 true、
   * `lambda = 0` で false に set される。 UI overlay (= 「因果律跳躍 / Causality Jump」)
   * が subscribe して true 中ずっと表示する continuous state 通知。 凍結 `causallyFrozen`
   * (= Rule A 状態通知) と完全対称 (= 2026-05-04 user 指示)。
   *
   * 旧設計 (= `causalityJumpCount` counter + 1.2s flash、 `isLargeJump` 閾値で trigger)
   * は instantaneous event 通知だったが、 凍結 (continuous) と非対称で「凍結中に跳躍が
   * 起こらないように見える」 user 観察の原因になった。 continuous boolean に変更して、
   * 凍結 / 跳躍の状態通知を完全対称化。
   */
  causalityJumping: boolean;
  /**
   * WebGL context が失われた状態が **連続して短時間で再発** したとき (= 自動 remount で
   * 復帰できない catastrophic 状態) に立つ flag。 通常の context loss は `canvasGeneration`
   * 増分で React に Canvas を unmount + remount させ、 R3F が新 WebGL context を作って scene
   * を再構築する透過的復旧で吸収する設計のため、 本 flag は watchdog 専用 (= overlay 表示
   * 条件)。 詳細: `RelativisticGame.tsx` の polling listener + `WebGLLostOverlay`。
   */
  webglContextLost: boolean;
  /**
   * PeerJS signaling layer (= WebSocket to PeerServer) が **N 秒以上死亡持続** した時に
   * 立つ flag。 sleep-wake / network split / OS suspend resume で WebSocket 切断後の同
   * Peer instance 再接続が PeerJS 既知挙動で困難 (= `Cannot connect to new Peer after
   * disconnecting from server` で stuck) になるため、 user に「再読込」 を促す escape hatch。
   *
   * 設計: `webglContextLost` と同型の boolean flag、 `SignalingLostOverlay` が subscribe して
   * modal 表示。 詳細思想: `design/network-recovery.md` 軸 2 (escape hatch 軸) + 軸 3
   * (H3: PeerJS WebSocket 切断後の再接続困難)。
   *
   * 立つ条件 (2026-12、 軸 10 で絞った): シグナリングが戻らない (`disconnected` か致命的な
   * error) **かつ** 生きている対戦相手が 1 人も居ない状態が 10 秒続いたとき。 相手が生きて
   * いる間は立てない (対戦は P2P で続けられる)。 戻れば `PeerProvider` が自動で下ろす。
   *
   * Bug 11 plan 候補 (e) として 2026-05-05 導入。
   */
  signalingDead: boolean;
  /**
   * `signalingDead` が立ったとき、 このタブがシグナリングサーバーに一度も繋がって
   * いなかったか。 true なら「届きません」 (最初から届かない)、 false なら「接続が
   * 失われました」 (繋がった後に切れた) の文面を出す。
   */
  signalingNeverConnected: boolean;
  /**
   * Canvas remount 用の generation counter。 WebGL context loss 検知のたびに increment、
   * 各 `<Canvas key="...">` に含めることで React が Canvas を unmount + mount し直し、 R3F
   * が新 WebGL context を作る → scene 全体を seamless に再構築する自動復旧経路。 user は
   * 1-2 frame の flash で済み、 page reload 不要。 詳細は `RelativisticGame.tsx` の useEffect
   * polling listener。
   */
  canvasGeneration: number;
  displayNames: Map<string, string>;
  /**
   * 各 peer の選んだ機体形状 (viewMode)。 intro メッセージ受信で更新、 player.viewMode の
   * staging 領域として機能。 必要性: intro が phaseSpace より先着すると receiver の players
   * map に該当 peer 未登録 → setPlayers で `existing===null` で update を drop してしまう
   * race を回避するため、 displayNames と同じ独立 map で保持し、 phaseSpace 経路の player
   * 新規作成時に本 map から viewMode を読み取って初期 entry に乗せる。
   * 自機本人の viewMode は `state.viewMode` (= local setting) が source of truth、 本 map は
   * **他者観察用 + 自機 player entry の同期用**。
   */
  playerViewModes: Map<string, ViewMode>;

  // --- Non-reactive state (read via getState() only, no re-render) ---
  processedLasers: Set<string>;
  pendingSpawnEvents: PendingSpawnEvent[];
  lighthouseSpawnTime: Map<string, number>;
  /**
   * Authority 解体 Stage E: 各 peer が観測した LH の最後の laser 発射 wallTime。
   * LH owner はこの Map を読んで fire interval を守る。非 owner peer も laser
   * 受信時に更新するため、beacon migration で owner が交代しても自動的に連続性が保たれる。
   */
  lighthouseLastFireTime: Map<string, number>;
  /**
   * Authority 解体 Stage C: kill/respawn の authoritative event log。
   * deadPlayers / invincibleUntil / scores / pendingKillEvents はすべて
   * これらの log から派生 (selectIsDead / selectInvincibleIds /
   * selectPendingKillEvents)。
   */
  killLog: KillEventRecord[];
  respawnLog: RespawnEventRecord[];
  /**
   * Phase C1: 被弾 event log。selectPostHitUntil (i-frame 起点) + UI HIT flash
   * の trigger に使う。lethal / non-lethal 問わず append、tail slice で cap。
   */
  hitLog: HitEventRecord[];

  // --- 視点・操作系設定 ---
  viewMode: ViewMode;
  controlScheme: ControlScheme;
  boundaryMode: BoundaryMode;
  arenaWallsVisible: boolean;
  openCylinderShape: OpenCylinderShape;

  /**
   * Stale 判定済 peer ID 集合 (= 5s 以上 phaseSpace が来てない) の **store mirror**。
   * 正本は `useStaleDetection.staleFrozenAtRef` (= `Map<peerId, frozenAt wallTime>`)、
   * ここは `buildSnapshot` 等の zustand-only コードから読むための同期コピー。 mirror
   * は `Set<string>` (= キー集合のみ) で、 buildSnapshot は membership check しか
   * 使わないため値 (= frozenAt) は不要。
   *
   * **同期ポリシー** (2026-05-04 二重管理解消): 全 mutation 経路 (= checkStale add /
   * recoverStale / cleanupPeer) で `syncStoreMirror()` を即呼び。 旧版の「mutation は
   * ref のみ → 次 tick の drift detection で sync」 設計は M26 「症状検知 → 別 path
   * で吸収」 の絆創膏 sign で、 ad-hoc delete の散在で drift 不可避だった。 mutation 即
   * sync で原理的に drift 不可避化。
   *
   * **用途**: `buildSnapshot` で stale 判定済 peer を新 joiner 向け snapshot から
   * 除外する。 stale player は host が「もう居ない」 と判定済なので、 新 joiner に
   * 渡すと **古い pos.t を持つ phantom player → 新 joiner の過去光円錐内 → freeze 永続**
   * の bug 源になる (2026-04-28 「後から入った client 永遠凍結」 root cause)。
   */
  staleFrozenIds: ReadonlySet<string>;

  // --- Actions: state setters ---
  setPlayers: (updater: PlayersUpdater) => void;
  setLasers: (updater: LasersUpdater) => void;
  setScores: (scores: Record<string, number>) => void;
  setSpawns: (updater: SpawnsUpdater) => void;
  setFrozenWorldLines: (
    updater: (prev: FrozenWorldLine[]) => FrozenWorldLine[],
  ) => void;
  setDebrisRecords: (updater: (prev: DebrisRecord[]) => DebrisRecord[]) => void;
  setKillNotification: (v: KillNotification3D | null) => void;
  setMyGhostPhaseSpace: (v: PhaseSpace | null) => void;
  setCausallyFrozen: (v: boolean) => void;
  /** Rule B (= 因果律跳躍) の現在の fire 状態を set。 「因果律跳躍」 overlay が subscribe。 */
  setCausalityJumping: (v: boolean) => void;
  setWebglContextLost: (v: boolean) => void;
  setSignalingDead: (v: boolean) => void;
  setSignalingNeverConnected: (v: boolean) => void;
  /**
   * Bug 11 candidate (a) signaling layer 経路: PeerProvider が peer-unavailable
   * 等の signaling layer signal を受けた時に呼ぶ。 useStaleDetection が mount 時に
   * `markStale` closure を register する (= 初期値は no-op)。 zustand action 経由に
   * したのは、 PeerProvider が React tree 上で useStaleDetection (=
   * RelativisticGame で hook) より上層にいて props/context で渡せないため。
   *
   * 思想 doc: design/network-recovery.md 軸 2 (3 layer 独立 fault detector)。
   *
   * **race**: register は RelativisticGame mount で発火、 PeerProvider mount は先 →
   * 起動 1-2 frame は no-op。 但し PeerProvider 側が `connectionPhase === "connected"`
   * + `players.has(peerId)` を condition にするため、 register 前の起動 transient で
   * 呼ばれた markStaleId は **対象が players map に未登録 → caller 側で skip**、 結果
   * race の漏れは無い (= no-op で呼ばれても何も起きない)。
   */
  markStaleId: (id: string, wallTime?: number) => void;
  /** markStaleId と対称、 useStaleDetection の recoverStale を register。 現状 caller 不在だが対称性のため expose。 */
  recoverStaleId: (id: string) => void;
  incrementCanvasGeneration: () => void;

  // --- Actions: game logic ---
  handleKill: (
    victimId: string,
    killerId: string,
    hitPos: { t: number; x: number; y: number; z: number },
    myId: string | null,
  ) => void;
  /**
   * 統合 spawn/respawn action。新規 player (init / snapshot) も既存 player の
   * respawn も同じ経路を通り、必ず以下を行う:
   *   1. phaseSpace + worldLine を spawn 位置 (静止) で再生成
   *   2. respawnLog に entry 追加 (invincibility 起点)
   *   3. pendingSpawnEvents に entry 追加 (過去光円錐到達で spawn ring 発火)
   *   4. LH なら lighthouseSpawnTime を更新
   *   5. 自機なら myGhostPhaseSpace を null にリセット (= 次回死亡で lazy init される)
   * 「既存」「新規」の差は phaseSpace/worldLine の作り方ではなく、保存する識別情報
   * (color / displayName / ownerId) の出所のみ。spawn ring の出方は player 種別に
   * 関係なく統一 (旧 handleRespawn の self 即時 spawns / 他者 pendingSpawnEvents の
   * 二経路を一本化)。Migration 経路 (= LH の owner 差し替えだけで spawn 不要) は
   * 呼び出し側で setPlayers 直更新する。
   */
  handleSpawn: (
    playerId: string,
    position: { t: number; x: number; y: number; z: number },
    myId: string | null,
    color: string,
    options?: {
      displayName?: string;
      ownerId?: string;
      /**
       * 4-velocity 空間成分 (= γ·v)。 死亡 → 復活の通常経路では省略 (= u=0 静止)、
       * stale 復帰の ballistic 経路では凍結時 u を継承するために渡す。
       */
      u?: { x: number; y: number; z: number };
    },
  ) => void;
  /**
   * Phase C1: 被弾処理。energy を damage 減算し、`< 0` なら handleKill を呼ぶ。
   * post-hit i-frame / respawn 無敵 / 既死の場合は no-op。
   * owner 側 (victim === myId、または LH owner) だけが呼ぶべきだが、本体は呼び
   * 出し側がフィルタ済みという前提で素直に実行する。
   */
  handleDamage: (
    victimId: string,
    killerId: string,
    hitPos: { t: number; x: number; y: number; z: number },
    damage: number,
    laserDir: Vector3,
    myId: string | null,
  ) => void;
  /** Phase C1: energy のみ set (自機 fire/thrust 消費 + 自然回復の tick で使う)。 */
  setPlayerEnergy: (playerId: string, energy: number) => void;

  // --- Actions: small helpers ---
  removePlayer: (playerId: string) => void;
  setDisplayName: (playerId: string, name: string) => void;
  /** 他 peer の機体形状を staging map に保存 (= intro 経由)。 player entry が未登録でも
   *  保持し、 phaseSpace 受信時の新規 entry 作成で読み出される。 */
  setPlayerViewMode: (playerId: string, viewMode: ViewMode | undefined) => void;
  addProcessedLaser: (laserId: string) => void;
  cleanupProcessedLasers: (threshold: number) => void;

  // --- 視点・操作系 setters ---
  setViewMode: (mode: ViewMode) => void;
  setControlScheme: (scheme: ControlScheme) => void;
  setBoundaryMode: (mode: BoundaryMode) => void;
  setArenaWallsVisible: (v: boolean) => void;
  setOpenCylinderShape: (v: OpenCylinderShape) => void;

  /** stale set の mirror update 用。 useStaleDetection が ref 変更時に同期コピー。 */
  setStaleFrozenIds: (ids: ReadonlySet<string>) => void;
}

// ---------------------------------------------------------------------------
// Store implementation
// ---------------------------------------------------------------------------

export const useGameStore = create<GameState>()((set, get) => ({
  // Reactive
  players: new Map(),
  lasers: [],
  scores: {},
  spawns: [],
  frozenWorldLines: [],
  debrisRecords: [],
  killNotification: null,
  myGhostPhaseSpace: null,
  causallyFrozen: false,
  causalityJumping: false,
  webglContextLost: false,
  signalingDead: false,
  signalingNeverConnected: false,
  canvasGeneration: 0,
  displayNames: new Map(),
  playerViewModes: new Map(),

  // Non-reactive
  processedLasers: new Set(),
  pendingSpawnEvents: [],
  lighthouseSpawnTime: new Map(),
  lighthouseLastFireTime: new Map(),
  killLog: [],
  respawnLog: [],
  hitLog: [],

  // 視点・操作系 default は localStorage から復元
  viewMode: loadViewMode(),
  controlScheme: loadControlScheme(),
  boundaryMode: loadBoundaryMode(),
  arenaWallsVisible: loadArenaWallsVisible(),
  openCylinderShape: loadOpenCylinderShape(),

  staleFrozenIds: new Set<string>(),

  // -----------------------------------------------------------------------
  // State setters
  // -----------------------------------------------------------------------

  setPlayers: (updater) =>
    set((state) => ({ players: updater(state.players) })),

  setLasers: (updater) => set((state) => ({ lasers: updater(state.lasers) })),

  setScores: (scores) => set({ scores }),

  setSpawns: (updater) => set((state) => ({ spawns: updater(state.spawns) })),

  setFrozenWorldLines: (updater) =>
    set((state) => ({ frozenWorldLines: updater(state.frozenWorldLines) })),

  setDebrisRecords: (updater) =>
    set((state) => ({ debrisRecords: updater(state.debrisRecords) })),

  setKillNotification: (v) => set({ killNotification: v }),
  setMyGhostPhaseSpace: (v) => set({ myGhostPhaseSpace: v }),
  setCausallyFrozen: (v) => set({ causallyFrozen: v }),
  setCausalityJumping: (v) => set({ causalityJumping: v }),
  setWebglContextLost: (v) => set({ webglContextLost: v }),
  setSignalingDead: (v) => set({ signalingDead: v }),
  setSignalingNeverConnected: (v) => set({ signalingNeverConnected: v }),
  // 初期値 no-op、 useStaleDetection mount で実 closure (= staleFrozenAtRef を変更
  // して syncStoreMirror) を register。 mount 前に呼ばれても safe (= no-op)。
  markStaleId: () => {},
  recoverStaleId: () => {},
  incrementCanvasGeneration: () =>
    set((s) => ({ canvasGeneration: s.canvasGeneration + 1 })),

  // -----------------------------------------------------------------------
  // handleKill — absorbs RelativisticGame.tsx L155-208
  // -----------------------------------------------------------------------

  handleKill: (victimId, killerId, hitPos, myId) => {
    const state = get();
    const victim = state.players.get(victimId);
    if (!victim) return;
    // Guard: already dead (derive from killLog vs respawnLog)
    if (selectIsDead(state, victimId)) return;

    // Freeze world line
    const frozen: FrozenWorldLine = {
      id: nextFrozenId(victimId),
      playerId: victimId,
      worldLine: victim.worldLine,
      color: victim.color,
    };

    // Generate debris。 explosion は victim.color (= 「死んだ player の色の煙」、
    // 2026-05-04 odakin 指定で 2026-04-21 の universal EXPLOSION_DEBRIS_COLOR を撤回)。
    // 設計動機: 誰が死んだかが視覚的に即時判別できる (= HUD kill log まで視線移動不要)、
    // 「最初の頃」 の per-victim 色 hero 視覚を復活。 hit debris (= laser 被弾時の軽煙) は
    // 引き続き universal HIT_DEBRIS_COLOR (= warm silver) で別軸 (= lethal hit 時は hit
    // silver + explosion victim 色の 2 層が降り、 同一 victim でも視覚 2 段で「laser 着弾
    // → 爆発」 の時系列が読める)。 LH は LIGHTHOUSE_COLOR (cyan) で爆発。
    const explosionParticles = generateExplosionParticles(victim.phaseSpace.u);
    const newDebris: DebrisRecord = {
      deathPos: hitPos,
      particles: explosionParticles,
      color: victim.color,
      type: "explosion",
    };

    // displayName fallback cascade (= ControlPanel.resolveName と同 pattern、
    // 2026-05-16 odakin 報告「撃破エフェクトで相手の名前ではなく njqn9au3k 等 ID
    // になっちゃってる」 修復): victim.displayName が undefined でも displayNames
    // staging map (= intro 経路で先着登録された displayName) を 2 段目 fallback と
    // して check。 intro/phaseSpace 受信 race で player entry の displayName が
    // 未反映でも、 staging map 側に displayName があれば拾えるようにする。
    // 旧仕様は 1 段目で undefined だと即 id.slice に落ちて短い ID が表示されていた。
    const victimName = isLighthouse(victimId)
      ? LIGHTHOUSE_DISPLAY_NAME
      : (victim.displayName ??
         state.displayNames.get(victimId) ??
         victimId.slice(0, 6));

    // Stage C: authoritative event log entry (now source of truth for
    // UI-pending kill rendering and score derivation)
    const killLogEntry: KillEventRecord = {
      victimId,
      killerId,
      hitPos,
      wallTime: Date.now(),
      victimName,
      victimColor: victim.color,
      firedForUi: false,
      firedImageCells: [],
    };

    // Batch update (arrays must go through set() to survive state transitions)。
    // 2026-05-04 isDead 二重管理解消: applyKill (= 旧 isDead=true 強制 set) は撤去。
    // 死亡判定は killLog / respawnLog から derive (= selectIsDead) に統一。 victim の
    // phaseSpace / worldLine は kill 時点の値が「players Map 内で凍結保持」 される
    // (= ここで players map を update しないため、 既存 entry がそのまま残る)。
    set({
      frozenWorldLines: [...state.frozenWorldLines, frozen].slice(
        -MAX_FROZEN_WORLDLINES,
      ),
      debrisRecords: [...state.debrisRecords, newDebris].slice(-MAX_DEBRIS),
      killLog: [...state.killLog, killLogEntry],
      // ghost の動的 phaseSpace 初期値: 死亡時 phaseSpace を copy。 以後 useGameLoop の
      // 死亡分岐で生存時物理を流用して update される (= 自機 入力で thrust / heading /
      // friction / energy)。 静的 death meta (= pos, u, heading) は本 set 不要、
      // `players.get(myId).phaseSpace` (= applyKill で死亡時刻凍結保持) から derive。
      // 万一 本 path を通らずに死亡 state 遷移 (= snapshot 経路 等) しても useGameLoop
      // dead branch で `myGhostPhaseSpace ?? freshMe.phaseSpace` の lazy init で補正、
      // 「set 漏れ」 が原理的に発生しない (= 2026-05-04 plan: mydeathevent-decomposition)。
      ...(victimId === myId
        ? { myGhostPhaseSpace: victim.phaseSpace }
        : {}),
    });
  },

  // -----------------------------------------------------------------------
  // handleSpawn — 統合 spawn/respawn (旧 handleRespawn + RelativisticGame init
  // + snapshot self-not-in-snapshot を一本化)
  // -----------------------------------------------------------------------

  handleSpawn: (playerId, position, myId, color, options) => {
    const state = get();

    if (isLighthouse(playerId)) {
      state.lighthouseSpawnTime.set(playerId, Date.now());
    }

    const now = Date.now();

    // Spawn 位置で phaseSpace + worldLine を再生成。 通常 (死亡 → 復活) は u=0 静止、
    // stale 復帰 ballistic では options.u に凍結時 u を渡して慣性運動継続。
    const u =
      options?.u !== undefined
        ? createVector3(options.u.x, options.u.y, options.u.z)
        : vector3Zero();
    const ps = createPhaseSpace(
      createVector4(position.t, position.x, position.y, position.z),
      u,
    );
    const newWorldLine = appendWorldLine(
      createWorldLine(MAX_WORLDLINE_HISTORY),
      ps,
    );

    const existing = state.players.get(playerId);
    const player: RelativisticPlayer = existing
      ? {
          ...existing,
          phaseSpace: ps,
          worldLine: newWorldLine,
          energy: ENERGY_MAX,
        }
      : {
          id: playerId,
          // 2026-05-06 NPC 非対称 plan: kind は ID prefix から derive (= LH なら 'npc'、
          // それ以外 'human')。 human の causality 入力 filter で `isNpc(player)` 経由で
          // 使う。 `isLighthouse(id)` と現時点で同値だが意味的に別軸 (= 詳細は types.ts
          // RelativisticPlayer.kind docstring + plan §1.5)。
          kind: isLighthouse(playerId) ? "npc" : "human",
          ownerId: options?.ownerId ?? playerId,
          phaseSpace: ps,
          worldLine: newWorldLine,
          color,
          displayName: options?.displayName,
          energy: ENERGY_MAX,
        };

    const nextPlayers = new Map(state.players);
    nextPlayers.set(playerId, player);

    const respawnLogEntry: RespawnEventRecord = {
      playerId,
      position,
      wallTime: now,
    };
    const pendingSpawnEvent: PendingSpawnEvent = {
      id: `spawn-${playerId}-${now}`,
      playerId,
      pos: position,
      color: player.color,
      firedImageCells: [],
    };

    set({
      players: nextPlayers,
      respawnLog: [...state.respawnLog, respawnLogEntry],
      pendingSpawnEvents: [
        ...state.pendingSpawnEvents,
        pendingSpawnEvent,
      ].slice(-MAX_PENDING_SPAWN_EVENTS),
      ...(playerId === myId ? { myGhostPhaseSpace: null } : {}),
    });
  },

  // -----------------------------------------------------------------------
  // handleDamage (Phase C1) — energy 減算 + 致命判定
  // -----------------------------------------------------------------------

  handleDamage: (victimId, killerId, hitPos, damage, laserDir, myId) => {
    const state = get();
    const victim = state.players.get(victimId);
    if (!victim) return;
    // 既死: 何もしない (kill 発生後にリレー遅延で届く hit 対策)
    if (selectIsDead(state, victimId)) return;
    const now = Date.now();
    // respawn 無敵中: damage 無視 (kill も発生させない)
    if (selectInvincibleUntil(state, victimId) > now) return;
    // Post-hit i-frame: 直近 hit から POST_HIT_IFRAME_MS 未満は完全 no-op。
    // hitLog にも append しない (さもないと i-frame が連打で無限延長、UI も
    // latest wallTime を読んで flash が消えなくなる)。
    if (selectPostHitUntil(state, victimId) > now) return;

    const newEnergy = victim.energy - damage;
    const isLethal = newEnergy < 0;

    const hitEntry: HitEventRecord = {
      victimId,
      killerId,
      hitPos,
      damage,
      wallTime: now,
    };
    const nextHitLog = [...state.hitLog, hitEntry].slice(-MAX_HIT_LOG);

    // 被弾デブリは lethal / non-lethal 問わず生成。
    // 2026-04-21 odakin 指定で universal `HIT_DEBRIS_COLOR` (warm silver) に移行、
    // 2026-05-16 odakin 指示で「撃った人 (= killer) の色を混ぜよう」 → `HIT_DEBRIS_COLOR`
    // base に killer.color を 0.5 lerp で混ぜる設計に再変更 (= killer 識別性を debris
    // 自体に持たせる、 HUD / kill log との 2 経路 視覚化)。 killer が players map に
    // 居ない場合 (= disconnect / stale 等) は base silver で fallback。 lerp 比 0.5 は
    // PLC laser marker tint (= 同 commit 群) と統一、 過剰なら 0.35 程度に調整可能。
    // lethal path では handleKill が追加で `victim.color` の explosion を重ねる
    // (= 2026-05-04 odakin 指定で explosion は per-victim 色)、 結果として hit (killer+silver)
    // + explosion (victim) の 2 層で「誰が誰を撃った」 が視覚で読める。
    const killer = state.players.get(killerId);
    const hitColor = killer
      ? mixColors(HIT_DEBRIS_COLOR, killer.color, 0.5)
      : HIT_DEBRIS_COLOR;
    const hitParticles = generateHitParticles(victim.phaseSpace.u, laserDir);
    const hitDebris: DebrisRecord = {
      deathPos: hitPos,
      particles: hitParticles,
      color: hitColor,
      type: "hit",
    };
    const nextDebris = [...state.debrisRecords, hitDebris].slice(-MAX_DEBRIS);

    // Non-lethal: energy を更新、hitLog + hit debris を commit。kill は出さない。
    if (!isLethal) {
      const nextPlayers = new Map(state.players);
      nextPlayers.set(victimId, { ...victim, energy: newEnergy });
      set({
        players: nextPlayers,
        hitLog: nextHitLog,
        debrisRecords: nextDebris,
      });
      return;
    }

    // Lethal: hitLog + hit debris を先に commit、その後 handleKill へ委譲して
    // 上に victim 色の explosion を重ねる。energy は明示 0 にしておく
    // (respawn で ENERGY_MAX にリセット)。
    const nextPlayers = new Map(state.players);
    nextPlayers.set(victimId, { ...victim, energy: 0 });
    set({
      players: nextPlayers,
      hitLog: nextHitLog,
      debrisRecords: nextDebris,
    });
    get().handleKill(victimId, killerId, hitPos, myId);
  },

  setPlayerEnergy: (playerId, energy) =>
    set((state) => {
      const p = state.players.get(playerId);
      if (!p) return state;
      if (p.energy === energy) return state;
      const next = new Map(state.players);
      next.set(playerId, { ...p, energy });
      return { players: next };
    }),

  // -----------------------------------------------------------------------
  // Small helpers
  // -----------------------------------------------------------------------

  removePlayer: (playerId) =>
    set((state) => {
      const next = new Map(state.players);
      next.delete(playerId);
      return { players: next };
    }),

  setDisplayName: (playerId, name) => {
    set((state) => {
      if (state.displayNames.get(playerId) === name) return state;
      const next = new Map(state.displayNames);
      next.set(playerId, name);
      return { displayNames: next };
    });
  },

  setPlayerViewMode: (playerId, viewMode) => {
    set((state) => {
      const cur = state.playerViewModes.get(playerId);
      if (cur === viewMode) return state;
      const next = new Map(state.playerViewModes);
      if (viewMode === undefined) {
        next.delete(playerId);
      } else {
        next.set(playerId, viewMode);
      }
      return { playerViewModes: next };
    });
  },

  addProcessedLaser: (laserId) => {
    get().processedLasers.add(laserId);
  },

  cleanupProcessedLasers: (threshold) => {
    const state = get();
    if (state.processedLasers.size > threshold) {
      state.processedLasers.clear();
    }
  },

  setViewMode: (viewMode) => {
    saveViewMode(viewMode);
    set({ viewMode });
  },

  setControlScheme: (controlScheme) => {
    saveControlScheme(controlScheme);
    set({ controlScheme });
  },

  setBoundaryMode: (boundaryMode) => {
    saveBoundaryMode(boundaryMode);
    set({ boundaryMode });
  },

  setArenaWallsVisible: (v) => {
    saveArenaWallsVisible(v);
    set({ arenaWallsVisible: v });
  },

  setOpenCylinderShape: (v) => {
    saveOpenCylinderShape(v);
    set({ openCylinderShape: v });
  },

  setStaleFrozenIds: (ids) => set({ staleFrozenIds: ids }),
}));

// ---------------------------------------------------------------------------
// Selectors (Stage C: event log を source of truth に)
// ---------------------------------------------------------------------------

type LogState = Pick<GameState, "killLog" | "respawnLog" | "hitLog">;

/**
 * `selectIsDead` / `selectDeadPlayerIds` 専用の narrow 型 (= killLog + respawnLog のみ
 * に依存)。 React component で hitLog 非依存に subscribe + memoize するため (= hitLog
 * subscribe で非致命 hit でも re-render する coupling を避ける、 2026-05-04 isDead
 * 二重管理解消で SceneContent / HUD に導入した pattern)。 LogState は structural subtype。
 */
type DeathLogState = Pick<GameState, "killLog" | "respawnLog">;

/** 各プレイヤーの latest kill wallTime。victimId ごとに最大値。 */
const latestKillTime = (state: DeathLogState): Map<string, number> => {
  const m = new Map<string, number>();
  for (const e of state.killLog) {
    const prev = m.get(e.victimId);
    if (prev === undefined || e.wallTime > prev) m.set(e.victimId, e.wallTime);
  }
  return m;
};

/** 各プレイヤーの latest respawn wallTime。playerId ごとに最大値。 */
const latestRespawnTime = (state: DeathLogState): Map<string, number> => {
  const m = new Map<string, number>();
  for (const e of state.respawnLog) {
    const prev = m.get(e.playerId);
    if (prev === undefined || e.wallTime > prev) m.set(e.playerId, e.wallTime);
  }
  return m;
};

/** プレイヤーが現在死んでいるか (latest kill > latest respawn)。 */
export const selectIsDead = (
  state: DeathLogState,
  playerId: string,
): boolean => {
  const kills = latestKillTime(state).get(playerId);
  if (kills === undefined) return false;
  const resp = latestRespawnTime(state).get(playerId) ?? -Infinity;
  return kills > resp;
};

/** 現在死んでいる全プレイヤー ID。hit detection の dead フィルタ用。 */
export const selectDeadPlayerIds = (state: DeathLogState): Set<string> => {
  const lastKill = latestKillTime(state);
  const lastResp = latestRespawnTime(state);
  const dead = new Set<string>();
  for (const [id, kTime] of lastKill) {
    const rTime = lastResp.get(id) ?? -Infinity;
    if (kTime > rTime) dead.add(id);
  }
  return dead;
};

/**
 * プレイヤーの invincibility 終了 wallTime。respawn が無ければ 0 (= never)。
 * LH は invincibility 対象外なので -Infinity。
 */
export const selectInvincibleUntil = (
  state: LogState,
  playerId: string,
): number => {
  if (isLighthouse(playerId)) return -Infinity;
  const rTime = latestRespawnTime(state).get(playerId);
  return rTime === undefined ? 0 : rTime + INVINCIBILITY_DURATION;
};

/** 現在無敵中の全プレイヤー ID。hit detection の invincible フィルタ用。 */
export const selectInvincibleIds = (
  state: LogState,
  now: number,
): Set<string> => {
  const ids = new Set<string>();
  for (const [id, rTime] of latestRespawnTime(state)) {
    if (isLighthouse(id)) continue;
    if (rTime + INVINCIBILITY_DURATION > now) ids.add(id);
  }
  return ids;
};

/** UI 反映待ちの kill events (firedForUi === false)。過去光円錐到達判定で消化される。 */
export const selectPendingKillEvents = (state: LogState): KillEventRecord[] =>
  state.killLog.filter((e) => !e.firedForUi);

/**
 * Phase C1: 被弾 i-frame 終了 wallTime。hitLog の victimId 最新 wallTime +
 * POST_HIT_IFRAME_MS。hit 履歴が無ければ 0 (= never)。
 * handleDamage が同 frame 複数 hit を 1 発扱いにするために使う。
 *
 * 灯台にも適用 (2026-04-19): 以前は LH 短絡 `return 0` で毎発有効としていたが、
 * 集中砲火で LH が即死する挙動が爽快感より理不尽寄りに振れるとの判断で人間と
 * 共通化。LIGHTHOUSE_HIT_DAMAGE = 0.2 / ENERGY_MAX = 1.0 で 6 発死は変えず、
 * 最短殺害時間が 5 × POST_HIT_IFRAME_MS = 2.5s になる。なお `selectInvincibleUntil`
 * は依然として LH 短絡 (-Infinity) — 5s respawn 無敵は LH には不要。
 */
export const selectPostHitUntil = (
  state: LogState,
  victimId: string,
): number => {
  let latest = 0;
  for (const e of state.hitLog) {
    if (e.victimId !== victimId) continue;
    if (e.wallTime > latest) latest = e.wallTime;
  }
  return latest === 0 ? 0 : latest + POST_HIT_IFRAME_MS;
};

// ---------------------------------------------------------------------------
// GC (Stage C-4)
// ---------------------------------------------------------------------------

/**
 * Event log の garbage collection。
 * - killLog: firedForUi 済み + 対応 respawn が存在する (= 既に復活した) kill を削除。
 *   UI 未反映 (firedForUi=false) のものは過去光円錐到達で消化するまで残す。
 * - respawnLog: 各プレイヤーの latest 1 件のみ残す (invincibility 計算に必要)。
 *   古い respawn は kill とペアで消費済み。
 * - 両者とも safety cap (MAX_KILL_LOG / MAX_RESPAWN_LOG) を超えたら古いものから切る。
 *
 * 変更が無い場合は **同じ参照** を返し、zustand の set をトリガーしない。
 */
export const gcLogs = (
  killLog: KillEventRecord[],
  respawnLog: RespawnEventRecord[],
): { killLog: KillEventRecord[]; respawnLog: RespawnEventRecord[] } => {
  // 各プレイヤーの latest respawn wallTime
  const latestResp = new Map<string, number>();
  for (const e of respawnLog) {
    const prev = latestResp.get(e.playerId);
    if (prev === undefined || e.wallTime > prev)
      latestResp.set(e.playerId, e.wallTime);
  }

  const nextKill = killLog.filter((e) => {
    if (!e.firedForUi) return true; // UI 消化待ち
    const r = latestResp.get(e.victimId);
    if (r === undefined) return true; // respawn 未発生 (= 死亡継続)
    return r <= e.wallTime; // respawn 発生前の kill は削除済み、これはまだ未解決
  });

  // 各プレイヤーの最新 respawn 1 件のみ残す
  const seen = new Set<string>();
  const reversed: RespawnEventRecord[] = [];
  for (let i = respawnLog.length - 1; i >= 0; i--) {
    const e = respawnLog[i];
    if (seen.has(e.playerId)) continue;
    seen.add(e.playerId);
    reversed.push(e);
  }
  const nextResp = reversed.reverse();

  // Safety cap
  const capKill =
    nextKill.length > MAX_KILL_LOG ? nextKill.slice(-MAX_KILL_LOG) : nextKill;
  const capResp =
    nextResp.length > MAX_RESPAWN_LOG
      ? nextResp.slice(-MAX_RESPAWN_LOG)
      : nextResp;

  // 長さ不変なら同じ参照を返す (kill / respawn の transform は削除のみなので
  // 長さ不変 ⇔ 内容不変)
  return {
    killLog: capKill.length === killLog.length ? killLog : capKill,
    respawnLog: capResp.length === respawnLog.length ? respawnLog : capResp,
  };
};

// Diagnostic helper: dev console から store を覗けるようにする (2026-05-02 ghost
// freeze bug の調査用)。 全 ship 後も残してある — `window.__game.getState()` で
// 任意フィールド (myGhostPhaseSpace / players / ...) を取れる。 prod でも有効、 leak は
// なし (game state のみ、 secrets 無し)。
if (typeof window !== "undefined") {
  (window as unknown as { __game: typeof useGameStore }).__game = useGameStore;
}
