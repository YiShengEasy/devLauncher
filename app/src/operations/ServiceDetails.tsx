import { nativeMessage } from "@/nativeMessage";
import { t as tr } from "../i18n";
import { Button } from "@/components/ui/controls";
import { ExternalLink, Terminal } from "lucide-react";
import { checkedPorts, checkedServices, healthSummary, canStop, probeForService,
  type OperationsProject, type OperationsService, type OperationsStatus } from "./model";
import { runningDuration } from "./logText";

interface Props {
  project: OperationsProject;
  status?: OperationsStatus;
  lastChecked: string;
  onVisit: (url: string) => void;
  onPort: (port: number) => void;
  onLogs: (stepId: string) => void;
  onEdit: () => void;
}

export function ServiceDetails({ project, status, lastChecked, onVisit, onPort, onLogs, onEdit }: Props) {
  const named = checkedServices(project, status);
  const services: OperationsService[] = [...named,
    ...checkedPorts(project, status).filter(port => !named.some(s => s.port === port))
      .map(port => ({ id: "port-" + port, name: tr("TCP 服务", "TCP service"), port, url: "" }))];
  const summary = healthSummary(project, status);
  const steps = status?.run?.steps ?? [];
  const sessions = steps.filter(step => step.terminalSessionId);
  return <section className="ops-service-list" aria-label={tr("项目服务", "Project services")}>
    <header>
      <h2>{tr("服务", "Services")}</h2>
      {services.length > 0 && <span className={summary.healthy ? "ops-healthy" : ""}>{summary.text}</span>}
      {canStop(status) && <span>{tr("运行", "Run")} {runningDuration(status?.run?.startedAt)}</span>}
      {services.length > 0 && <span>{status?.checkedAt ? new Date(status.checkedAt).toLocaleTimeString() : lastChecked} {tr("检查", "Check")}</span>}
      <Button variant="ghost" density="compact" onClick={onEdit}>{tr("配置服务检查", "Configure checks")}</Button>
    </header>
    {!services.length && !sessions.length && <p>{tr("尚未配置检查。可从启动步骤导入本机端口，或手动添加服务。", "Import local ports from launch steps or add services manually.")}</p>}
    {services.map(service => {
      const port = status?.ports.find(p => p.port === service.port);
      const probe = probeForService(service, status);
      const healthy = probe?.owner === "foreign" || probe?.owner === "unknown" ? false
        : service.health || service.launch ? probe?.healthy : port?.reachable;
      const reason = probe?.owner === "foreign" ? tr("端口冲突 · 其他目录", "Port conflict · Different folder")
        : probe?.owner === "unknown" ? tr("进程归属未知", "Unknown owner") : probe?.message ? nativeMessage(probe.message) : (healthy === undefined ? tr("待检查", "Pending") : healthy ? tr("TCP 可达", "TCP reachable") : tr("TCP 连接失败", "TCP failed"));
      const session = sessions.find(s => s.stepId === service.launch?.stepId);
      return <div key={service.id ?? service.port} className="ops-service-row">
        <i className={"ops-dot " + (healthy === undefined ? "unknown" : healthy ? "running" : "unhealthy")}/>
        <span title={service.launch?.worktree}>{service.name}{service.checkOnly && <small> {tr("· 外部", "· External")}</small>}</span>
        <Button density="compact" className="ops-port" title={tr("查看端口 ", "View port ") + service.port + tr(" 的监听进程", " listeners")} onClick={() => onPort(service.port)}>:{service.port}</Button>
        <small className={healthy === false ? "ops-error" : ""}>{reason}{probe && " · " + probe.latencyMs + "ms"}</small>
        {session && <Button density="compact" onClick={() => onLogs(session.stepId)} aria-label={tr("查看", "View") + service.name + tr("日志", "Logs")}><Terminal size={14}/>{tr("日志", "Logs")}</Button>}
        {service.url && <Button density="compact" onClick={() => onVisit(service.url)} aria-label={tr("打开 ", "Open ") + service.name}><ExternalLink size={14}/></Button>}
      </div>;
    })}
    {sessions.filter(step => !services.some(s => s.launch?.stepId === step.stepId)).map(step =>
      <div className="ops-service-row" key={step.stepId}>
        <i className="ops-dot"/><span>{step.name}</span><small>{tr("托管终端 · 未绑定服务检查", "Managed terminal · No service checks")}</small>
        <Button density="compact" onClick={() => onLogs(step.stepId)} aria-label={tr("查看", "View") + step.name + tr("日志", "Logs")}><Terminal size={14}/>{tr("日志", "Logs")}</Button>
      </div>)}
  </section>;
}
