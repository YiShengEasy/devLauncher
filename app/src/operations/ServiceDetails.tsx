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
      .map(port => ({ id: "port-" + port, name: "TCP 服务", port, url: "" }))];
  const summary = healthSummary(project, status);
  const steps = status?.run?.steps ?? [];
  const sessions = steps.filter(step => step.terminalSessionId);
  return <section className="ops-service-list" aria-label="项目服务">
    <header>
      <h2>服务</h2>
      {services.length > 0 && <span className={summary.healthy ? "ops-healthy" : ""}>{summary.text}</span>}
      {canStop(status) && <span>运行 {runningDuration(status?.run?.startedAt)}</span>}
      {services.length > 0 && <span>{status?.checkedAt ? new Date(status.checkedAt).toLocaleTimeString() : lastChecked} 检查</span>}
      <Button variant="ghost" density="compact" onClick={onEdit}>配置服务检查</Button>
    </header>
    {!services.length && !sessions.length && <p>尚未配置检查。可从启动步骤导入本机端口，或手动添加服务。</p>}
    {services.map(service => {
      const port = status?.ports.find(p => p.port === service.port);
      const probe = probeForService(service, status);
      const healthy = probe?.owner === "foreign" || probe?.owner === "unknown" ? false
        : service.health || service.launch ? probe?.healthy : port?.reachable;
      const reason = probe?.owner === "foreign" ? "端口冲突 · 其他目录"
        : probe?.owner === "unknown" ? "进程归属未知" : probe?.message ?? (healthy === undefined ? "待检查" : healthy ? "TCP 可达" : "TCP 连接失败");
      const session = sessions.find(s => s.stepId === service.launch?.stepId);
      return <div key={service.id ?? service.port} className="ops-service-row">
        <i className={"ops-dot " + (healthy === undefined ? "unknown" : healthy ? "running" : "unhealthy")}/>
        <span title={service.launch?.worktree}>{service.name}{service.checkOnly && <small> · 外部</small>}</span>
        <Button density="compact" className="ops-port" title={"查看端口 " + service.port + " 的监听进程"} onClick={() => onPort(service.port)}>:{service.port}</Button>
        <small className={healthy === false ? "ops-error" : ""}>{reason}{probe && " · " + probe.latencyMs + "ms"}</small>
        {session && <Button density="compact" onClick={() => onLogs(session.stepId)} aria-label={"查看" + service.name + "日志"}><Terminal size={14}/>日志</Button>}
        {service.url && <Button density="compact" onClick={() => onVisit(service.url)} aria-label={"打开 " + service.name}><ExternalLink size={14}/></Button>}
      </div>;
    })}
    {sessions.filter(step => !services.some(s => s.launch?.stepId === step.stepId)).map(step =>
      <div className="ops-service-row" key={step.stepId}>
        <i className="ops-dot"/><span>{step.name}</span><small>托管终端 · 未绑定服务检查</small>
        <Button density="compact" onClick={() => onLogs(step.stepId)} aria-label={"查看" + step.name + "日志"}><Terminal size={14}/>日志</Button>
      </div>)}
  </section>;
}
