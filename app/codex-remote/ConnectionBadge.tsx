import { t as tr } from "./locale";
import { Badge } from "antd";
import { useConnection } from "./transport";

const routes = {
  lan: { label: tr("局域网直连", "LAN"), color: "#14855f" },
  public: { label: tr("公网隧道", "Tunnel"), color: "#1766ed" },
  preview: { label: tr("本机预览", "Preview"), color: "#69778c" },
  reconnecting: { label: tr("正在重连", "Reconnecting"), color: "#ba6500" },
  unknown: { label: tr("在线", "Online"), color: "#14855f" },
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
