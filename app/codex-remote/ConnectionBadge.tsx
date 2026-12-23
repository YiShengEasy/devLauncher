import { t as tr } from "./locale";
import { Badge } from "antd";
import { useConnection } from "./transport";

const routes = {
  turn: { label: tr("TURN 中继", "TURN relay"), color: "var(--info)" },
  p2p: { label: tr("公网直连", "P2P"), color: "var(--success)" },
  direct: { label: tr("实时通道", "WebRTC"), color: "var(--success)" },
  lan: { label: tr("局域网直连", "LAN"), color: "var(--success)" },
  public: { label: tr("公网隧道", "Tunnel"), color: "var(--info)" },
  preview: { label: tr("本机预览", "Preview"), color: "var(--violet)" },
  reconnecting: { label: tr("正在重连", "Reconnecting"), color: "var(--orange)" },
  unknown: { label: tr("在线", "Online"), color: "var(--success)" },
};

export function ConnectionBadge({ offline, chat }: { offline: boolean; chat?: boolean }) {
  const { route, ms } = useConnection();
  const path = offline ? "reconnecting" : route;
  if (chat && path === "unknown") return null;
  const { color, label } = routes[path];
  const measured = path !== "reconnecting" && path !== "unknown" && ms != null && Number.isFinite(ms);
  return <span className="connection" data-route={path}>
    <Badge color={color} text={label} />
    {measured && <span className="latency" title={tr("往返延迟", "Round trip")}>{Math.round(ms)} ms</span>}
  </span>;
}
