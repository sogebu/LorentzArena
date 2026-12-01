import { useI18n } from "../../i18n/I18nContext";
import { useGameStore } from "../../stores/game-store";

/**
 * シグナリング (PeerServer との線) が戻らず、 **かつ生きている対戦相手が 1 人も居ない**
 * 状態が続いたとき、 状況を知らせて「再読込」 を選べるようにする escape hatch overlay。
 *
 * **背景**: sleep-wake / network split / OS suspend resume でシグナリングの WebSocket が
 * 切れる。 シグナリングは新しい相手と引き合わせる窓口で、 対戦中のデータは P2P で流れる
 * ので、 相手が生きている間は対戦を続けられる = その間はこの overlay を出さない
 * (接続パネルの「シグナリング: 再接続中」 の 1 行だけ)。 相手も居ない = 固まった状態の
 * ときだけ出す。
 *
 * **設計**:
 * - state ソース: `useGameStore.signalingDead` (= `PeerProvider.tsx` の useEffect が
 *   「シグナリングが落ちている かつ 生きている相手が居ない」 を 10 sec watch して立てる)
 * - 文面は 2 種: 一度も繋がっていない (`signalingNeverConnected`) なら「届きません」、
 *   繋がった後に切れたなら「接続が失われました」
 * - 復元: `PeerManager` が裏で繋ぎ直しを続けていて、 戻れば `PeerProvider` が flag を
 *   下ろし、 この overlay は自動で消える。 待てないときは「再読込」
 *
 * **思想 doc**: [`design/network-recovery.md`](../../../design/network-recovery.md)
 *   軸 2 (escape hatch 軸) + 軸 3 H3 + 軸 10 (2026-12: 出す条件を絞った)。
 * **実装 plan**: [`plans/2026-05-05-network-split-rule-b-runaway.md`](../../../plans/2026-05-05-network-split-rule-b-runaway.md)
 *   §3 (e)。
 */
export const SignalingLostOverlay = () => {
  const { t } = useI18n();
  const lost = useGameStore((s) => s.signalingDead);
  const neverConnected = useGameStore((s) => s.signalingNeverConnected);

  if (!lost) return null;

  const prefix = neverConnected ? "signalingUnreachable" : "signalingLost";

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1100,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 16,
        padding: 24,
        background: "rgba(0, 0, 0, 0.82)",
        color: "#fff",
        textAlign: "center",
        fontSize: 16,
        WebkitTapHighlightColor: "transparent",
      }}
    >
      <div style={{ fontSize: 20, fontWeight: 600, marginBottom: 4 }}>
        {t(`${prefix}.title`)}
      </div>
      <div style={{ maxWidth: 480, lineHeight: 1.5, opacity: 0.92 }}>
        {t(`${prefix}.body`)}
      </div>
      <button
        type="button"
        onClick={() => {
          window.location.reload();
        }}
        style={{
          marginTop: 12,
          padding: "10px 24px",
          fontSize: 16,
          fontWeight: 600,
          color: "#fff",
          background: "#3a86ff",
          border: "none",
          borderRadius: 6,
          cursor: "pointer",
        }}
      >
        {t("signalingLost.reloadButton")}
      </button>
    </div>
  );
};
