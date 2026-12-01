import { beforeEach, describe, expect, it } from "vitest";
import {
  clearConnectionLog,
  getConnectionLogText,
  logConnectionEvent,
  scrub,
} from "./connectionLog";

/**
 * 接続の記録に、 アドレス・サーバーの名前・部屋名が入らないことの test。
 * 記録は利用者がコピーして人に渡すものなので、 入れないものを機械で固定する。
 */
describe("scrub", () => {
  it("部屋の入口の ID から部屋名を伏せる", () => {
    expect(scrub("dc-pending la-my-secret-room")).toBe("dc-pending la-<room>");
    expect(scrub("Could not connect to peer la-default")).toBe(
      "Could not connect to peer la-<room>",
    );
  });

  it("乱数の peer ID はそのまま残す", () => {
    expect(scrub("dc-open 1lnqafvxo")).toBe("dc-open 1lnqafvxo");
    expect(scrub("host-id probe-abc123xyz")).toBe("host-id probe-abc123xyz");
  });

  it("IPv4 / IPv6 らしい並びを伏せる", () => {
    expect(scrub("candidate 192.168.0.10 port")).toBe("candidate <ip> port");
    expect(scrub("addr fe80:0:0:0:1:2:3:4 x")).toBe("addr <ip> x");
  });

  it("URL を伏せる", () => {
    expect(scrub("failed wss://signal.example.org:9000/peerjs?key=x")).toBe(
      "failed <url>",
    );
    expect(scrub("ice turn:relay.example.org:3478")).toBe("ice <url>");
  });

  it("普通の語は変えない", () => {
    expect(scrub("signaling=disconnected")).toBe("signaling=disconnected");
    expect(scrub("network Lost connection to server.")).toBe(
      "network Lost connection to server.",
    );
    expect(scrub("the function returns: nothing")).toBe(
      "the function returns: nothing",
    );
  });
});

describe("getConnectionLogText", () => {
  beforeEach(() => clearConnectionLog());

  it("出来事を時刻つきで並べ、 header も伏せて出す", () => {
    logConnectionEvent("game:signaling=open");
    logConnectionEvent("game:dc-pending", "la-room42");
    const text = getConnectionLogText(["peers now: la-room42:open abc123xyz:open"]);
    expect(text).toContain("LorentzArena connection log");
    expect(text).toContain("game:signaling=open");
    expect(text).toContain("game:dc-pending la-<room>");
    expect(text).toContain("peers now: la-<room>:open abc123xyz:open");
    expect(text).not.toContain("room42");
  });

  it("直近の分だけ持つ (古いものから捨てる)", () => {
    for (let i = 0; i < 450; i++) logConnectionEvent("tick", `n${i}`);
    const text = getConnectionLogText();
    expect(text).toContain("entries: 400 (max 400)");
    expect(text).not.toContain("tick n49\n");
    expect(text).toContain("tick n50\n");
    expect(text).toContain("tick n449");
  });
});
