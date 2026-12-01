/**
 * 接続の記録 (in-memory ring buffer)。
 *
 * English:
 *   - A small, bounded log of connection events (signaling status changes, PeerJS error
 *     types, per-peer data-channel open/close, host migration decisions, overlay shown).
 *   - Kept only in this tab's memory. The player can copy it from the connection panel
 *     and paste it into a bug report, so that a field failure comes with evidence.
 *
 * 日本語:
 *   - 接続まわりで起きたことを、 直近の分だけ端末の中に持つ記録です。
 *   - 現場で「切れた」 ときに何が起きたかを後から確かめるためのもの。 接続パネルの
 *     「接続ログをコピー」 で取り出せます。
 *
 * 入れないもの: IP アドレス、 シグナリング / TURN サーバーの名前や URL、 部屋名、 プレイヤー名。
 * 入るのは 時刻・出来事の種類・乱数の peer ID・PeerJS の error の種類だけ。 下の `scrub` が、
 * 部屋の入口の ID (`la-{部屋名}`) に含まれる部屋名と、 アドレスらしい文字列を伏せる。
 */

const MAX_ENTRIES = 400;

type Entry = { t: number; kind: string; detail: string };

const entries: Entry[] = [];
const startedAt = Date.now();

/**
 * 部屋名・URL・IPv4 / IPv6 らしい並びを伏せる。
 * 部屋の入口の peer ID は `la-{部屋名}` なので、 そのまま書くと部屋名が出る。
 * URL と IP は PeerJS の message に紛れ込んだ場合の保険。
 */
export const scrub = (text: string): string =>
  text
    .replace(/\bla-[A-Za-z0-9_-]+/g, "la-<room>")
    .replace(/\b(?:wss?|https?|stuns?|turns?):\/?\/?[^\s"')]+/gi, "<url>")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "<ip>")
    .replace(/\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b/gi, "<ip>");

export const logConnectionEvent = (kind: string, detail = ""): void => {
  entries.push({ t: Date.now(), kind, detail: scrub(detail).slice(0, 200) });
  if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
};

const two = (n: number) => String(n).padStart(2, "0");
const clock = (t: number): string => {
  const d = new Date(t);
  return `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, "0")}`;
};

/**
 * コピー用の text。 `header` は呼び出し側が足す行 (build 値・役割・相手の一覧など)。
 * header も `scrub` を通す (相手の一覧に部屋の入口の ID が入るため)。 ブラウザの種類だけは
 * 版の数字が IP の形に見えるので、 ここで伏せずに足す。
 */
export const getConnectionLogText = (header: string[] = []): string => {
  const userAgent =
    typeof navigator !== "undefined" ? navigator.userAgent : "(unknown)";
  const lines = [
    "LorentzArena connection log",
    `page opened: ${new Date(startedAt).toISOString()}`,
    `copied: ${new Date().toISOString()}`,
    ...header.map(scrub),
    `user agent: ${userAgent}`,
    `entries: ${entries.length} (max ${MAX_ENTRIES})`,
    "---",
    ...entries.map(
      (e) => `${clock(e.t)} +${((e.t - startedAt) / 1000).toFixed(1)}s ${e.kind}${e.detail ? ` ${e.detail}` : ""}`,
    ),
  ];
  return lines.join("\n");
};

/** test 用。 */
export const clearConnectionLog = (): void => {
  entries.length = 0;
};
