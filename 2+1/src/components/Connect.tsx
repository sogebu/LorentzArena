import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../i18n";
import { usePeer } from "../hooks/usePeer";
import { getConnectionLogText } from "../services/connectionLog";
import { useGameStore } from "../stores/game-store";
import { isTouchDevice } from "./game/hud/utils";

const AUTO_MINIMIZE_MS = 5000;

declare const __BUILD_TIME__: string;

/**
 * clipboard に text を書く。 `navigator.clipboard` は安全な文脈 (https / localhost) で
 * しか使えないので、 LAN の http で開いた場合は textarea + execCommand に落とす。
 */
const copyText = async (text: string): Promise<boolean> => {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
};

const Connect = () => {
  const {
    connections,
    myId,
    peerStatus,
    networkingEnv,
    activeTransport,
    availableTransports,
    connectionPhase,
    roomName,
    isHost,
    setActiveTransport,
  } = usePeer();
  const showTransportSelector = availableTransports.length > 1;
  const { t } = useI18n();
  // Bug 11 plan §3 (c): staleFrozenIds (= app 層で「応答なし」 認定された peer の集合)
  // を subscribe して下記 peer entry の表示切替に使用。 staleFrozenIds は zustand
  // canonical state、 useStaleDetection の syncStoreMirror 経由で常時 mirror。
  const stale = useGameStore((s) => s.staleFrozenIds);
  const [isMinimized, setIsMinimized] = useState(false);
  // 接続ログのコピーの結果 (ボタンの文字を 2 秒だけ変える)
  const [copyState, setCopyState] = useState<"idle" | "done" | "failed">(
    "idle",
  );
  const handleCopyLog = async () => {
    // 見出しに入れるのは build 値・通信方式・役割・乱数の ID だけ。 サーバーの名前・
    // アドレス・部屋名は入れない (connectionLog.ts の方針)。
    const role =
      connectionPhase === "connected" ? (isHost ? " (host)" : " (client)") : "";
    const peers = connections
      .map(
        (c) =>
          `${c.id}:${c.open ? (stale.has(c.id) ? "stale" : "open") : "closed"}`,
      )
      .join(" ");
    const text = getConnectionLogText([
      `build: ${__BUILD_TIME__} JST`,
      `transport: ${activeTransport}`,
      `phase: ${connectionPhase}${role}`,
      `my id: ${myId ?? "-"}`,
      `signaling now: ${peerStatus.status}${peerStatus.status === "error" ? ` ${peerStatus.type ?? ""}` : ""}`,
      `peers now: ${peers || "-"}`,
    ]);
    const ok = await copyText(text);
    setCopyState(ok ? "done" : "failed");
    setTimeout(() => setCopyState("idle"), 2000);
  };
  // マウント後 AUTO_MINIMIZE_MS で自動最小化。mobile 限定: PC はパネル常時展開。
  // ユーザーが 1 回でも手動操作したら以降発動しない。
  const userInteractedRef = useRef(false);
  useEffect(() => {
    if (!isTouchDevice) return;
    const timer = setTimeout(() => {
      if (!userInteractedRef.current) setIsMinimized(true);
    }, AUTO_MINIMIZE_MS);
    return () => clearTimeout(timer);
  }, []);

  const peerStatusText = useMemo(() => {
    switch (peerStatus.status) {
      case "open":
        return t("connect.signaling.ok");
      case "connecting":
        return t("connect.signaling.connecting");
      case "disconnected":
        return t("connect.signaling.disconnected");
      case "error":
        return `${t("connect.signaling.error")}${peerStatus.type ? `(${peerStatus.type})` : ""} ${peerStatus.message}`;
      default:
        return t("connect.signaling.unknown");
    }
  }, [peerStatus, t]);

  const phaseText = useMemo(() => {
    switch (connectionPhase) {
      case "trying-host":
        return `${t("connect.transport")}: "${roomName}"${t("connect.phase.tryingHost")}`;
      case "connecting-client":
        return `${t("connect.transport")}: "${roomName}"${t("connect.phase.connectingClient")}`;
      case "connected":
        return isHost
          ? `${t("connect.room")} "${roomName}" — ${t("connect.phase.host")}`
          : `${t("connect.room")} "${roomName}" — ${t("connect.phase.client")}`;
      case "manual":
        return t("connect.phase.manual");
    }
  }, [connectionPhase, roomName, isHost, t]);

  return (
    <div className="connection-panel">
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginBottom: "10px",
        }}
      >
        <h3 style={{ margin: 0, fontSize: "1.1em" }}>{t("connect.title")}</h3>
        <button
          type="button"
          onClick={() => {
            userInteractedRef.current = true;
            setIsMinimized((v) => !v);
          }}
          style={{
            padding: "2px 8px",
            fontSize: "0.8em",
            backgroundColor: "transparent",
            border: "1px solid rgba(255, 255, 255, 0.3)",
          }}
        >
          {isMinimized ? t("connect.expand") : t("connect.minimize")}
        </button>
      </div>

      {!isMinimized && (
        <>
          <div className="id-display">
            <p
              style={{
                margin: "5px 0",
                fontSize: "0.95em",
                fontWeight: "bold",
              }}
            >
              {phaseText}
            </p>
            <p style={{ margin: "5px 0", fontSize: "0.9em" }}>
              {t("connect.transport")}:{" "}
              {activeTransport === "peerjs" ? "PeerJS(WebRTC)" : "WS Relay"}
            </p>
            <p style={{ margin: "5px 0", fontSize: "0.9em" }}>
              {t("connect.yourId")}: {myId || t("connect.generating")}
            </p>
            <p style={{ margin: "5px 0", fontSize: "0.85em", opacity: 0.9 }}>
              {peerStatusText}
            </p>

            {peerStatus.status === "error" &&
              peerStatus.type !== "unavailable-id" && (
                <p
                  style={{
                    margin: "6px 0 0",
                    fontSize: "0.8em",
                    opacity: 0.85,
                  }}
                >
                  {t("connect.networkHelp")}
                </p>
              )}

          </div>

          {connections.length > 0 && (
            <div className="connections-list">
              <h3>{t("connect.peers")}</h3>
              <ul>
                {connections.map((conn) => {
                  // Bug 11 plan §3 (c) HUD 整合化: 3 状態 (= connected / stale /
                  // disconnected) で表示を切替。 物理層 (conn.open) と app 層
                  // (staleFrozenIds) は独立 state で:
                  // - open=true && !stale → "connected" 緑「接続中」 (= 健康)
                  // - open=true && stale  → "stale" 黄「応答なし」 (= silent failure、
                  //   sleep-wake / migration race で markStale 経路が触った peer)
                  // - open=false           → "disconnected" 赤「接続準備中/失敗」
                  // 思想 doc: design/network-recovery.md 軸 2 (per-peer view 軸)。
                  const isStale = conn.open && stale.has(conn.id);
                  const className = !conn.open
                    ? "disconnected"
                    : isStale
                      ? "stale"
                      : "connected";
                  const label = !conn.open
                    ? t("connect.peerClosed")
                    : isStale
                      ? t("connect.peerStale")
                      : t("connect.peerOpen");
                  return (
                    <li key={conn.id} className={className}>
                      {conn.id} ({label})
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          <details style={{ marginTop: "8px" }}>
            <summary style={{ cursor: "pointer", fontSize: "0.85em" }}>
              ▶ {t("connect.networkSettings")}
            </summary>
            <div style={{ fontSize: "0.8em", opacity: 0.9, marginTop: "6px" }}>
              <div>PeerServer host: {networkingEnv.peerHost}</div>
              <div>PeerServer port: {networkingEnv.peerPort}</div>
              <div>PeerServer path: {networkingEnv.peerPath}</div>
              <div>PeerServer secure: {networkingEnv.peerSecure}</div>
              <div>ICE servers: {networkingEnv.iceServers}</div>
              <div>ICE transport: {networkingEnv.iceTransportPolicy}</div>
              <div>Preferred transport: {networkingEnv.preferredTransport}</div>
              <div>WS relay URL: {networkingEnv.wsRelayUrl}</div>
              {showTransportSelector && (
                <div style={{ marginTop: "8px" }}>
                  <span>{t("connect.transport")}: </span>
                  <select
                    value={activeTransport}
                    onChange={(e) =>
                      setActiveTransport(e.target.value as "peerjs" | "wsrelay")
                    }
                  >
                    <option value="peerjs">PeerJS (WebRTC)</option>
                    <option value="wsrelay">WS Relay</option>
                  </select>
                </div>
              )}
            </div>
          </details>

          {/* 接続の記録: 切れたときに何が起きたかを後から確かめるためのもの。
              端末の中の直近の出来事だけで、 アドレスは入らない。 */}
          <button
            type="button"
            className="copy-log-button"
            onClick={handleCopyLog}
            style={{
              marginTop: "8px",
              padding: "2px 8px",
              fontSize: "0.8em",
              backgroundColor: "transparent",
              border: "1px solid rgba(255, 255, 255, 0.3)",
            }}
          >
            {copyState === "done"
              ? t("connect.copyLogDone")
              : copyState === "failed"
                ? t("connect.copyLogFailed")
                : t("connect.copyLog")}
          </button>
        </>
      )}
    </div>
  );
};

export default Connect;
