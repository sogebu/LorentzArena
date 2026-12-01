// シグナリングの線が切れたときの振る舞いを、 1 台の中で再現して確かめる道具。
//
//   ブラウザ (画面なしの Chrome、 N 個)
//      │  ws://127.0.0.1:9711   ← 外から切れる中継 (この file)
//      ▼
//   中継 ──► PeerServer 127.0.0.1:9710   (npm "peer" = 自分の PC に立てるものと同じ系統)
//
// プレイヤーどうしの通信 (WebRTC) は中継を通らないので、 シグナリングだけを切れる。
//
//   node harness.mjs <scenario> [...]   scenario を順に流し、 期待を自動で判定する
//   node harness.mjs all                全部
//   node harness.mjs serve              人が見るための常駐 (操作の頁 = http://127.0.0.1:9714/)
//
// 準備と scenario の一覧は README.md。
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PeerServer } from "peer";
import puppeteer from "puppeteer-core";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(HERE, ".build", "dist");
const OUT = path.join(HERE, ".out");
const PEER_PORT = 9710;
const PROXY_PORT = 9711;
const WEB_PORT = 9713;
const CONTROL_PORT = 9714;
const CHROME =
  process.env.CHROME ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const OVERLAYS = {
  lost: "ネットワーク接続が失われました",
  unreachable: "シグナリングサーバーに届きません",
};

let T0 = Date.now();
let lines = [];
const ts = () => `${((Date.now() - T0) / 1000).toFixed(1).padStart(6)}s`;
const log = (who, msg) => {
  const line = `${ts()} [${who}] ${msg}`;
  lines.push(line);
  console.log(line);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- PeerServer ----------
const peerServer = PeerServer({ port: PEER_PORT, path: "/" });
peerServer.on("connection", (c) => log("server", `registered ${c.getId()}`));
peerServer.on("disconnect", (c) => log("server", `removed ${c.getId()}`));

// ---------- 外から切れる中継 ----------
let mode = "pass"; // pass | refuse (断る) | hang (受けるが答えない = 無音)
let delayMs = 0; // シグナリングの 1 hop に足す遅れ
const pairs = new Set();
const hung = new Set();
const proxy = net.createServer((c) => {
  c.on("error", () => {});
  if (mode === "refuse") {
    c.destroy();
    return;
  }
  if (mode === "hang") {
    hung.add(c);
    c.on("close", () => hung.delete(c));
    return;
  }
  const u = net.connect(PEER_PORT, "127.0.0.1");
  u.on("error", () => {});
  const pair = { c, u, id: "?", frozen: false, keepUpstream: false };
  pairs.add(pair);
  c.on("data", (d) => {
    if (pair.id === "?") {
      const m = /[?&]id=([^&\s]+)/.exec(d.toString("latin1"));
      if (m) pair.id = m[1];
    }
    if (pair.frozen) return;
    if (delayMs > 0) setTimeout(() => !pair.frozen && u.write(d), delayMs);
    else u.write(d);
  });
  u.on("data", (d) => {
    if (pair.frozen) return;
    if (delayMs > 0) setTimeout(() => !pair.frozen && c.write(d), delayMs);
    else c.write(d);
  });
  c.on("close", () => {
    if (!pair.keepUpstream) u.destroy();
    pairs.delete(pair);
  });
  u.on("close", () => {
    if (!pair.keepUpstream) c.destroy();
  });
});
const matching = (pred) => [...pairs].filter((p) => pred(p.id));
/** ブラウザの側だけで線が切れる。 サーバーは気づかない (Wi-Fi の瞬断に相当)。 */
const dropClientSide = (pred) => {
  for (const p of matching(pred)) {
    p.keepUpstream = true;
    p.frozen = true;
    p.c.destroy();
    log("proxy", `client-side drop (server not told) id=${p.id}`);
  }
};
/** 両側で閉じる。 サーバーも相手が去ったと知る。 */
const dropBoth = (pred) => {
  for (const p of matching(pred)) {
    p.c.destroy();
    p.u.destroy();
    log("proxy", `clean drop (both sides) id=${p.id}`);
  }
};
const releaseHung = () => {
  for (const h of hung) h.destroy();
};
const resetNetwork = () => {
  mode = "pass";
  delayMs = 0;
  releaseHung();
  dropBoth(() => true);
};

// ---------- アプリ (build 済み) を配る ----------
const MIME = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
};
const web = http.createServer((req, res) => {
  let p = decodeURIComponent((req.url ?? "/").split("?")[0]);
  if (!p.startsWith("/LorentzArena")) {
    res.writeHead(404).end();
    return;
  }
  p = p.slice("/LorentzArena".length) || "/";
  if (p.endsWith("/")) p += "index.html";
  const file = path.join(DIST, p);
  if (!file.startsWith(DIST) || !fs.existsSync(file)) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, {
    "content-type": MIME[path.extname(file)] ?? "application/octet-stream",
    "cache-control": "no-store",
  });
  fs.createReadStream(file).pipe(res);
});

// ---------- ブラウザの client ----------
let browser;
const clients = new Map();

const addClient = async (name, room) => {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.evaluateOnNewDocument((n) => {
    try {
      localStorage.setItem("la-lang", "ja");
      localStorage.setItem("la-playerName", n);
    } catch {}
    // P2P が生きているかを見るために、 data channel の送受信を数える
    window.__dc = { sent: 0, recv: 0 };
    const hook = (ch) => {
      ch.addEventListener("message", () => {
        window.__dc.recv++;
      });
      const send = ch.send.bind(ch);
      ch.send = (d) => {
        window.__dc.sent++;
        return send(d);
      };
    };
    const Orig = window.RTCPeerConnection;
    const Wrapped = function (...args) {
      const pc = new Orig(...args);
      pc.addEventListener("datachannel", (e) => hook(e.channel));
      const create = pc.createDataChannel.bind(pc);
      pc.createDataChannel = (...a) => {
        const ch = create(...a);
        hook(ch);
        return ch;
      };
      return pc;
    };
    Wrapped.prototype = Orig.prototype;
    Object.setPrototypeOf(Wrapped, Orig);
    window.RTCPeerConnection = Wrapped;
    window.__raf = 0;
    const tick = () => {
      window.__raf++;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, name);
  page.on("console", async (m) => {
    const t = m.text();
    if (!/PeerProvider|PeerManager|Lost connection|ERROR/i.test(t)) return;
    let text = t;
    if (t.includes("JSHandle")) {
      const args = await Promise.all(
        m.args().map((a) => a.jsonValue().catch(() => "?")),
      );
      text = args
        .map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
        .join(" ");
    }
    log(name, `console: ${text.slice(0, 220)}`);
  });
  page.on("pageerror", (e) => log(name, `pageerror: ${String(e).slice(0, 200)}`));
  await page.goto(`http://127.0.0.1:${WEB_PORT}/LorentzArena/#room=${room}`);
  await page.waitForSelector('button[type="submit"]', { timeout: 20000 });
  await page.click('button[type="submit"]');
  await page.waitForSelector(".connection-panel", { timeout: 20000 });
  const c = {
    name,
    ctx,
    page,
    last: { sent: 0, recv: 0, raf: 0 },
    overlay: null, // 今出ている表示の種類
    overlaySeen: new Set(), // これまでに出た表示の種類
    state: null, // 直近の probe
    history: [],
  };
  clients.set(name, c);
  log(name, "entered the room");
  return c;
};

const removeClient = async (name) => {
  const c = clients.get(name);
  if (!c) return;
  clients.delete(name);
  await c.ctx.close().catch(() => {});
};

const probe = async (c) => {
  try {
    return await c.page.evaluate((overlays) => {
      const panel = document.querySelector(".connection-panel");
      const text = panel ? panel.innerText : "";
      const body = document.body.innerText;
      let overlay = null;
      for (const [k, v] of Object.entries(overlays)) {
        if (body.includes(v)) overlay = k;
      }
      return {
        overlay,
        hidden: document.hidden,
        sig: (/シグナリング[^\n]*/.exec(text) ?? [""])[0],
        role: (/(ルーム|部屋)[^\n]*/.exec(text) ?? [""])[0],
        id: (/ID[:：]\s*([a-z0-9-]+)/i.exec(text) ?? ["", ""])[1],
        peers: [...document.querySelectorAll(".connections-list li")].map(
          (li) => li.innerText.trim(),
        ),
        hasCopyLog: !!document.querySelector(".copy-log-button"),
        // 撃墜されている間は位置を送らない (ゲームの仕様)。 通信の途切れと区別するために見る。
        dead: body.includes("被撃墜"),
        dc: { ...window.__dc },
        raf: window.__raf,
      };
    }, OVERLAYS);
  } catch (e) {
    return { gone: String(e).slice(0, 80) };
  }
};

const snapshotAll = async (scenario) => {
  for (const c of clients.values()) {
    const s = await probe(c);
    if (s.gone) continue;
    const dSent = s.dc.sent - c.last.sent;
    const dRecv = s.dc.recv - c.last.recv;
    const dRaf = s.raf - c.last.raf;
    c.last = { sent: s.dc.sent, recv: s.dc.recv, raf: s.raf };
    c.state = { ...s, dSent, dRecv };
    c.history.push({ t: Date.now(), ...c.state });
    if (s.overlay !== c.overlay) {
      if (s.overlay) {
        c.overlaySeen.add(s.overlay);
        log(c.name, `★ overlay 「${OVERLAYS[s.overlay]}」 APPEARED`);
        await c.page
          .screenshot({ path: path.join(OUT, `${scenario}-${c.name}-${s.overlay}.png`) })
          .catch(() => {});
      } else {
        log(c.name, "☆ overlay disappeared");
      }
      c.overlay = s.overlay;
    }
    log(
      c.name,
      `state: overlay=${s.overlay ?? "no"} | ${s.sig} | ${s.role} | id=${s.id} | peers=[${s.peers.join(", ")}] | data sent+${dSent} recv+${dRecv} | frames+${dRaf}${s.dead ? " | (撃墜中)" : ""}${s.hidden ? " | (tab hidden!)" : ""}`,
    );
  }
};

let currentScenario = "";
const observe = async (seconds, everySec = 2) => {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    await sleep(everySec * 1000);
    await snapshotAll(currentScenario);
  }
};
/** 条件が成り立つまで見続ける (上限つき)。 成り立てば true。 */
const observeUntil = async (seconds, cond, everySec = 2) => {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    await sleep(everySec * 1000);
    await snapshotAll(currentScenario);
    if (cond()) return true;
  }
  return false;
};
const st = (name) => clients.get(name)?.state ?? {};
const idOf = async (name) => (await probe(clients.get(name))).id;
const sigOk = (name) => /接続OK/.test(st(name).sig ?? "");
const isHost = (name) => /ホスト/.test(st(name).role ?? "");
const isClient = (name) => /クライアント/.test(st(name).role ?? "");
const peerOpen = (name, peerId) =>
  (st(name).peers ?? []).some((p) => p.startsWith(peerId) && /接続済/.test(p));
/**
 * その client の送信が、 since 以降ずっと毎 2 秒 minPer2s 通以上だったか。
 * 撃墜されている間 (とその前後の 1 コマ) は位置を送らない仕様なので数えない。
 */
const sentKept = (name, since, minPer2s) => {
  const h = clients.get(name).history;
  return h.every((x, i) => {
    if (x.t < since) return true;
    if (x.dead || h[i - 1]?.dead || h[i + 1]?.dead) return true;
    return x.dSent >= minPer2s;
  });
};
const screenshot = async (name, label) => {
  const c = clients.get(name);
  if (!c) return;
  await c.page
    .screenshot({ path: path.join(OUT, `${currentScenario}-${name}-${label}.png`) })
    .catch(() => {});
};

/** 接続パネルの「接続ログをコピー」 を押し、 clipboard に渡された text とボタンの文字を返す。 */
const copyLog = async (name) => {
  const page = clients.get(name).page;
  await page.evaluate(() => {
    const orig = navigator.clipboard.writeText.bind(navigator.clipboard);
    navigator.clipboard.writeText = async (t) => {
      window.__copied = t;
      try {
        await orig(t);
      } catch {
        // 画面なしのブラウザでは focus が無く失敗することがある。 渡された text だけ見る。
      }
    };
  });
  await page.click(".copy-log-button");
  await sleep(400);
  return page.evaluate(() => ({
    text: String(window.__copied ?? ""),
    label: document.querySelector(".copy-log-button")?.innerText ?? "",
  }));
};

// ---------- 期待の判定 ----------
let checks = [];
const check = (what, ok) => {
  checks.push({ what, ok: !!ok });
  log("check", `${ok ? "PASS" : "FAIL"} — ${what}`);
};
const neverOverlay = (name) => clients.get(name).overlaySeen.size === 0;

// ---------- scenario ----------
// それぞれ「したこと」 と「直した後に成り立つこと」 を check() で書く。
const scenarios = {
  // 1 人のシグナリングの線が、 その人の側だけで切れる (サーバーは気づかない)。
  async "client-cut"(room) {
    await addClient("A", room);
    await sleep(4000);
    await addClient("B", room);
    await observe(8);
    const idA = await idOf("A");
    const idB = await idOf("B");
    log("test", `=== B のシグナリングの線を B の側だけで切る (id=${idB}) ===`);
    const cutAt = Date.now();
    dropClientSide((id) => id === idB);
    const back = await observeUntil(20, () => sigOk("B"));
    check("B のシグナリングが 20 秒以内に「接続OK」 に戻る", back);
    await observe(14);
    check("B に画面を塞ぐ表示が出ない", neverOverlay("B"));
    check("B の対戦の送信が途切れない (毎 2 秒 100 通以上)", sentKept("B", cutAt, 100));
    check("B はホスト A と繋がったまま", peerOpen("B", idA));
    await screenshot("B", "after");
    // 接続ログ: ボタンを押して、 写された text を見る。
    const copied = await copyLog("B");
    check("B の接続パネルに「接続ログをコピー」 があり、 押すと「コピーしました」 になる", copied.label === "コピーしました");
    check(
      "接続ログに、 切断と繋ぎ直しが時刻つきで残っている",
      /game:signaling=disconnected/.test(copied.text) &&
        /game:reconnect-attempt/.test(copied.text) &&
        /game:reconnect-presumed-open/.test(copied.text),
    );
    check(
      "接続ログに、 部屋名・アドレス・port が入っていない",
      !copied.text.includes(room) && !/127\.0\.0\.1|9710|9711/.test(copied.text),
    );
    fs.writeFileSync(path.join(OUT, "client-cut-B-connection-log.txt"), `${copied.text}\n`);
    // 続けて: 繋ぎ直した線が実際に使えるか。 A が抜け、 B がホストを継ぎ、 新しい人が入る。
    log("test", "=== A (ホスト) が抜ける。 その後 C が入る ===");
    await removeClient("A");
    await observeUntil(12, () => isHost("B"));
    check("B がホストを継ぐ", isHost("B"));
    await addClient("C", room);
    const joined = await observeUntil(20, () => peerOpen("C", idB));
    check("新しく入った C が B に繋がる", joined);
  },

  // 線を両側で閉じる (サーバーも気づく)。 直す前から戻れていた形 = 壊していないことの確認。
  async "clean-close"(room) {
    await addClient("A", room);
    await sleep(4000);
    await addClient("B", room);
    await observe(8);
    const idA = await idOf("A");
    const idB = await idOf("B");
    log("test", `=== B のシグナリングの線を両側で閉じる (id=${idB}) ===`);
    const cutAt = Date.now();
    dropBoth((id) => id === idB);
    const back = await observeUntil(20, () => sigOk("B"));
    check("B のシグナリングが 20 秒以内に「接続OK」 に戻る", back);
    await observe(10);
    check("B に画面を塞ぐ表示が出ない", neverOverlay("B"));
    check("B の対戦の送信が途切れない (毎 2 秒 100 通以上)", sentKept("B", cutAt, 100));
    check("B はホスト A と繋がったまま", peerOpen("B", idA));
  },

  // サーバーが全員を 25 秒断り、 その後戻る。
  async "server-refuses"(room) {
    await addClient("A", room);
    await sleep(4000);
    await addClient("B", room);
    await observe(8);
    const idA = await idOf("A");
    const idB = await idOf("B");
    log("test", "=== サーバーが全員を 25 秒断る ===");
    const cutAt = Date.now();
    mode = "refuse";
    dropBoth(() => true);
    await observe(25);
    log("test", "=== サーバーが戻る ===");
    mode = "pass";
    const back = await observeUntil(45, () => sigOk("A") && sigOk("B"));
    check("戻った後、 A と B のシグナリングが「接続OK」 に戻る", back);
    await observe(20);
    check("A にも B にも画面を塞ぐ表示が出ない", neverOverlay("A") && neverOverlay("B"));
    check("B の対戦の送信が、 戻った後も途切れない", sentKept("B", cutAt, 100));
    check("ホスト A の画面で B が「接続済」 のまま", peerOpen("A", idB));
    check("B はホスト A と繋がったまま", peerOpen("B", idA));
    await addClient("C", room);
    const joined = await observeUntil(45, () => peerOpen("C", idA));
    check("その後に入った C が A に繋がる (部屋の入口が戻っている)", joined);
  },

  // サーバーへの道が全員 25 秒無音になり、 その後戻る。
  async "path-silent"(room) {
    await addClient("A", room);
    await sleep(4000);
    await addClient("B", room);
    await observe(8);
    const idA = await idOf("A");
    const idB = await idOf("B");
    log("test", "=== サーバーへの道が全員 25 秒無音になる ===");
    const cutAt = Date.now();
    mode = "hang";
    dropClientSide(() => true);
    await observe(25);
    await screenshot("B", "during");
    log("test", "=== 道が戻る ===");
    mode = "pass";
    releaseHung();
    const back = await observeUntil(75, () => sigOk("A") && sigOk("B"));
    check("道が戻った後、 A と B のシグナリングが「接続OK」 に戻る", back);
    check("A にも B にも画面を塞ぐ表示が出ない", neverOverlay("A") && neverOverlay("B"));
    check("A と B の対戦の送信が終始途切れない", sentKept("A", cutAt, 100) && sentKept("B", cutAt, 100));
    check("B はホスト A と繋がったまま", peerOpen("B", idA) && peerOpen("A", idB));
    await addClient("C", room);
    const joined = await observeUntil(75, () => peerOpen("C", idA));
    check("その後に入った C が A に繋がる (部屋の入口が戻っている)", joined);
  },

  // シグナリングは健全。 3 人のうちホストと次の順番の人が同時に抜ける。
  async "host-and-next-leave"(room) {
    await addClient("A", room);
    await sleep(4000);
    await addClient("B", room);
    await sleep(3000);
    await addClient("C", room);
    await observe(8);
    log("test", "=== A (ホスト) と B が同時に抜ける。 シグナリングは健全 ===");
    await Promise.all([removeClient("A"), removeClient("B")]);
    await observe(45);
    check("残った C に画面を塞ぐ表示が出ない", neverOverlay("C"));
    check("C のシグナリングは「接続OK」", sigOk("C"));
    check("C がホストになっている", isHost("C"));
  },

  // 最初からサーバーに届かない (断られる)。 後からサーバーが立つ。
  async "unreachable-refused"(room) {
    mode = "refuse";
    log("test", "=== 最初からサーバーに届かない (断られる) ===");
    await addClient("A", room);
    const shown = await observeUntil(20, () => st("A").overlay === "unreachable");
    check("「シグナリングサーバーに届きません」 の表示が出る", shown);
    check("「接続が失われました」 の文面は出ない", !clients.get("A").overlaySeen.has("lost"));
    log("test", "=== サーバーが立つ ===");
    mode = "pass";
    const back = await observeUntil(45, () => sigOk("A") && !st("A").overlay);
    check("サーバーが立つと、 再読込なしで繋がり表示が消える", back);
    await observe(4);
    check("A がホストとして部屋に入っている", isHost("A"));
  },

  // 最初からサーバーに届かない (無音)。 後から道が通る。
  async "unreachable-silent"(room) {
    mode = "hang";
    log("test", "=== 最初からサーバーに届かない (無音) ===");
    await addClient("A", room);
    const shown = await observeUntil(30, () => st("A").overlay === "unreachable");
    check("「シグナリングサーバーに届きません」 の表示が出る", shown);
    log("test", "=== 道が通る ===");
    mode = "pass";
    releaseHung();
    const back = await observeUntil(60, () => sigOk("A") && !st("A").overlay);
    check("道が通ると、 再読込なしで繋がり表示が消える", back);
    await observe(4);
    check("A がホストとして部屋に入っている", isHost("A"));
  },

  // シグナリングは健全だが遅い (1 hop に +1 秒)。
  async "slow-join"(room) {
    await addClient("A", room);
    await sleep(4000);
    const idA = await idOf("A");
    delayMs = Number(process.env.DELAY ?? 1000);
    log("test", `=== シグナリングの 1 hop に +${delayMs} ms。 B が入室 ===`);
    await addClient("B", room);
    const joined = await observeUntil(40, () => peerOpen("B", idA));
    check("B がホスト A に繋がる", joined);
    await observe(10);
    check("B はクライアントのまま (1 人だけのホストにならない)", isClient("B"));
    check(
      "B が途中で「ホスト」 になった瞬間が無い",
      clients.get("B").history.every((h) => !/ホスト/.test(h.role ?? "")),
    );
  },

  // シグナリングは健全。 ホストが順に抜ける: A、 落ち着いた後に B。
  async "hosts-leave-in-turn"(room) {
    await addClient("A", room);
    await sleep(4000);
    await addClient("B", room);
    await sleep(3000);
    await addClient("C", room);
    await sleep(3000);
    await addClient("D", room);
    await observe(8);
    log("test", "=== A (ホスト) が抜ける ===");
    await removeClient("A");
    await observe(20);
    log("test", "=== B (継いだホスト) が抜ける ===");
    await removeClient("B");
    const idC = await idOf("C");
    const idD = await idOf("D");
    const together = () =>
      (isHost("C") && isClient("D") && peerOpen("D", idC) && peerOpen("C", idD)) ||
      (isHost("D") && isClient("C") && peerOpen("C", idD) && peerOpen("D", idC));
    const ok = await observeUntil(50, together);
    const settledAt = Date.now();
    await observe(14); // 一瞬そう見えただけでないことを確かめる
    check("残った C と D が、 片方をホストにして同じ部屋で繋がっている (14 秒後も)", ok && together());
    check(
      "その後、 C と D の対戦の送信が途切れない",
      sentKept("C", settledAt, 100) && sentKept("D", settledAt, 100),
    );
    check("C にも D にも画面を塞ぐ表示が出ない", neverOverlay("C") && neverOverlay("D"));
  },
};

// ---------- 人が見るための常駐 ----------
const controlPage = (room) => `<!doctype html><html lang="ja"><meta charset="utf-8">
<title>シグナリングを切る操作の頁</title>
<style>
body{font-family:system-ui,sans-serif;max-width:46em;margin:2em auto;padding:0 1em;line-height:1.7;color:#222}
button{font-size:1em;padding:.5em 1em;margin:.2em .4em .2em 0;cursor:pointer}
code{background:#eee;padding:.1em .3em;border-radius:3px}
#state{font-weight:bold}
</style>
<h1>シグナリングを切る操作の頁</h1>
<p>この頁は、 この Mac の中だけで動く練習用のシグナリングサーバーを操作します。 本番には何も影響しません。</p>
<p>ゲーム: <a href="http://127.0.0.1:${WEB_PORT}/LorentzArena/#room=${room}" target="_blank">http://127.0.0.1:${WEB_PORT}/LorentzArena/#room=${room}</a>
(2 人で試すときは、 タブではなく<strong>別のウィンドウを 2 つ</strong>並べて開く。 ホストのタブを隠すと、 仕様でホストを降ります)</p>
<p>今の状態: <span id="state">…</span></p>
<p>
<button onclick="act('cut')">線を全員ぶん切る (サーバーは気づかない)</button>
<button onclick="act('silent')">サーバーへの道を無音にする</button>
<button onclick="act('refuse')">サーバーを止める (断る)</button>
<button onclick="act('heal')">元に戻す</button>
</p>
<h2>見るところ</h2>
<ol>
<li><strong>相手が居る間は画面を塞がない</strong>: ウィンドウ 2 つで同じ部屋に入る → 「サーバーへの道を無音にする」 → 20 秒待つ。 画面は塞がれず、 右上の接続パネルが「シグナリング: 再接続中...」 になる。 対戦は続く。 「元に戻す」 でしばらくすると「接続OK」 に戻る。</li>
<li><strong>1 人のときは知らせる</strong>: ウィンドウ 1 つで入る → 「サーバーへの道を無音にする」 → 10 秒ほどで「ネットワーク接続が失われました」。 「元に戻す」 と、 再読込しなくても表示が消える。</li>
<li><strong>最初から届かないとき</strong>: 先に「サーバーを止める」 → ゲームを開いて入る → 10 秒ほどで「シグナリングサーバーに届きません」。 「元に戻す」 と、 再読込しなくても繋がって表示が消える。</li>
<li><strong>接続ログをコピー</strong>: 右上の接続パネルのいちばん下のボタン。 貼り付けると、 上の操作で起きたことが時刻つきで並ぶ。</li>
</ol>
<script>
async function act(a){ await fetch('/act?do='+a,{method:'POST'}); refresh(); }
async function refresh(){ const r = await fetch('/state'); document.getElementById('state').textContent = await r.text(); }
refresh(); setInterval(refresh, 2000);
</script></html>`;

const serve = async () => {
  const room = "demo";
  const labels = { pass: "通常", refuse: "サーバー停止 (断る)", hang: "サーバーへの道が無音" };
  const control = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/state") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end(`${labels[mode]} / シグナリングに繋がっている線 ${pairs.size} 本`);
      return;
    }
    if (url.pathname === "/act" && req.method === "POST") {
      const what = url.searchParams.get("do");
      if (what === "cut") dropClientSide(() => true);
      if (what === "silent") {
        mode = "hang";
        dropClientSide(() => true);
      }
      if (what === "refuse") {
        mode = "refuse";
        dropBoth(() => true);
      }
      if (what === "heal") {
        mode = "pass";
        releaseHung();
      }
      log("control", `${what} → mode=${mode}`);
      res.writeHead(204).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(controlPage(room));
  });
  const port = Number(process.env.PORT) || CONTROL_PORT;
  await new Promise((r) => control.listen(port, "127.0.0.1", r));
  console.log(`control page: http://127.0.0.1:${port}/`);
  console.log(`game:         http://127.0.0.1:${WEB_PORT}/LorentzArena/#room=${room}`);
};

// ---------- main ----------
const runScenario = async (name) => {
  currentScenario = name;
  T0 = Date.now();
  lines = [];
  checks = [];
  resetNetwork();
  await sleep(500);
  const room = `repro${Math.random().toString(36).slice(2, 8)}`;
  log("test", `scenario ${name}, room ${room}`);
  try {
    await scenarios[name](room);
  } catch (e) {
    log("test", `ERROR ${e?.stack ?? e}`);
    check("scenario が例外なく最後まで走る", false);
  }
  for (const n of [...clients.keys()]) await removeClient(n);
  resetNetwork();
  const failed = checks.filter((c) => !c.ok).length;
  log("test", `RESULT ${name}: ${checks.length - failed}/${checks.length} passed`);
  fs.writeFileSync(path.join(OUT, `${name}.log`), `${lines.join("\n")}\n`);
  return { name, checks: [...checks] };
};

const main = async () => {
  if (!fs.existsSync(path.join(DIST, "index.html"))) {
    console.error("build が無い。 先に ./run.sh (または README の手順) で build する。");
    process.exit(2);
  }
  fs.mkdirSync(OUT, { recursive: true });
  await new Promise((r) => proxy.listen(PROXY_PORT, "127.0.0.1", r));
  await new Promise((r) => web.listen(WEB_PORT, "127.0.0.1", r));
  const args = process.argv.slice(2);
  if (args[0] === "serve") {
    await serve();
    return;
  }
  const names = args.length === 0 || args[0] === "all" ? Object.keys(scenarios) : args;
  for (const n of names) {
    if (!scenarios[n]) {
      console.error(`unknown scenario: ${n}\nknown: ${Object.keys(scenarios).join(", ")}`);
      process.exit(2);
    }
  }
  browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: [
      // 画面なしでも GPU で描かせる。 ソフトウェア描画 (GL=sw) だと 1 コマに数秒かかり、
      // タイマーが遅れて測定が歪む。
      ...(process.env.GL === "sw"
        ? ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"]
        : ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist"]),
      "--mute-audio",
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--disable-features=WebRtcHideLocalIpsWithMdns",
      "--window-size=800,600",
    ],
  });
  const results = [];
  for (const n of names) results.push(await runScenario(n));
  await browser.close().catch(() => {});
  console.log("\n===== summary =====");
  let failed = 0;
  for (const r of results) {
    for (const c of r.checks) {
      if (!c.ok) failed++;
      console.log(`${c.ok ? "PASS" : "FAIL"}  ${r.name}: ${c.what}`);
    }
  }
  console.log(`\n${failed === 0 ? "ALL PASSED" : `${failed} FAILED`}`);
  fs.writeFileSync(
    path.join(OUT, "summary.txt"),
    `${results.flatMap((r) => r.checks.map((c) => `${c.ok ? "PASS" : "FAIL"}  ${r.name}: ${c.what}`)).join("\n")}\n`,
  );
  process.exit(failed === 0 ? 0 : 1);
};
main();
