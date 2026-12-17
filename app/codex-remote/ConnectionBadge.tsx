import { Badge } from "antd";
import { useConnection } from "./transport";

const routes = {
  lan: { label: "局域网直连", color: "#14855f" },
  public: { label: "公网隧道", color: "#1766ed" },
  preview: { label: "本机预览", color: "#69778c" },
  reconnecting: { label: "正在重连", color: "#ba6500" },
  unknown: { label: "在线", color: "#14855f" },
};

export function ConnectionBadge({ offline, chat }: { offline: boolean; chat?: boolean }) {
  const { route, ms } = useConnection();
  const path = offline ? "reconnecting" : route;
  if (chat && path === "unknown") return null;
  const { color, label } = routes[path];
  const measured = path !== "reconnecting" && path !== "unknown" && ms != null && Number.isFinite(ms);
  return <span className="connection" data-route={path}>
    <Badge color={color} text={label} />
    {measured && <span className="latency" title="往返延迟">{Math.round(ms)} ms</span>}
  </span>;
}
