import { t as tr } from "../i18n";
import type { LaunchPlan } from "./launchPlans";
import type { WorkflowRun } from "@/types/actions";

export interface HttpHealth { protocol: "http" | "https"; path: string; expectedStatus: number; timeoutMs: number }
export interface ServiceLaunch { planId: string; stepId: string; worktree: string }
export interface OperationsService { checkOnly?: boolean; launch?: ServiceLaunch | null; id?: string; name: string; port: number; url: string; health?: HttpHealth | null }
export interface ServiceProbe { owner?: "worktree" | "foreign" | "unknown" | null; serviceId: string; port: number; mode: "tcp" | "http"; healthy: boolean; checkedAt: number; latencyMs: number; statusCode?: number | null; message: string; configuration?: HttpHealth | null }

export function probeForService(service: OperationsService, status?: OperationsStatus): ServiceProbe | undefined {
  return status?.services?.find((probe) => {
    if (probe.serviceId !== service.id || probe.port !== service.port) return false;
    if (!service.health) return probe.mode === "tcp";
    const config = probe.configuration;
    return probe.mode === "http" && config?.protocol === service.health.protocol && config.path === service.health.path
      && config.expectedStatus === service.health.expectedStatus && config.timeoutMs === service.health.timeoutMs;
  });
}

export function validateHealth(health?: HttpHealth | null): void {
  if (!health) return;
  if (!["http", "https"].includes(health.protocol) || !health.path.startsWith("/") || health.path.startsWith("//")
    || new TextEncoder().encode(health.path).length > 2048 || /[\s\x00-\x1f\x7f\\#]/.test(health.path)
    || !Number.isInteger(health.expectedStatus) || health.expectedStatus < 200 || health.expectedStatus > 599
    || !Number.isInteger(health.timeoutMs) || health.timeoutMs < 100 || health.timeoutMs > 5000) {
    throw new Error(tr("HTTP 健康检查需要有效路径、状态码（200–599）及超时（100–5000ms）", "Enter a valid path, status (200–599) and timeout (100–5000ms)"));
  }
}

export interface OperationsProject {
  localDirectory?: string;
  launchPlans?: LaunchPlan[];
  defaultPlanId?: string;
  id: string; name: string; workflowId: string; group: string;
  favorite: boolean; color: string; ports: number[];
  environment?: "local" | "test" | "production";
  icon?: string;
  url?: string;
  services?: OperationsService[];
  relatedWorkflowIds?: string[];
}
export interface OperationsDesktop { schemaVersion?: number; revision: number; projects: OperationsProject[] }
export interface OperationsStatus {
  latestAttempt?: WorkflowRun | null;
  activeRunId?: string | null;
  configVerified?: boolean;
  nextPlanId?: string;
  checkedPlanId?: string;
  checkedAt?: number;
  readiness?: "unknown" | "ready" | "failed";
  projectId: string; run?: WorkflowRun; activeSessions: number;
  ports: { port: number; reachable: boolean }[];
  services?: ServiceProbe[];
}
export type ServiceState = "unknown" | "starting" | "running" | "unhealthy" | "stopped" | "completed";
export const STATE_LABELS: Record<ServiceState, string> = {
  unknown: tr("未检查", "Unchecked"), starting: tr("执行中", "Working"), running: tr("运行中", "Running"), unhealthy: tr("需关注", "Needs attention"), stopped: tr("已停止", "Stopped"), completed: tr("已完成", "Done"),
};
export function serviceState(status?: OperationsStatus): ServiceState {
  if (!status) return "unknown";
  if (status.latestAttempt?.status === "failed") return "unhealthy";
  if (status.run && ["pending", "running", "waiting"].includes(status.run.status)) return "starting";
  if (status.run?.status === "failed" || status.readiness === "failed" && (status.activeSessions > 0 || status.ports.some(p => p.reachable))) return "unhealthy";
  if (status.readiness === "unknown" && status.ports.length && status.ports.some(p => p.reachable)) return "unknown";
  if (status.configVerified === false && status.readiness === "ready" && status.run?.status === "succeeded" && status.ports.some(p => p.reachable)) return "running";
  if (status.activeSessions > 0) return status.ports.some((p) => !p.reachable) || status.services?.some((s) => !s.healthy) ? "unhealthy" : "running";
  if (status.ports.some((p) => p.reachable)) return "unknown";
  if (status.run?.status === "succeeded" && !status.ports.length) return "completed";
  if (status.run?.status === "succeeded" && status.ports.length) return "unhealthy";
  return status.run ? "stopped" : "unknown";
}

type PlanSelection = Pick<OperationsStatus, "checkedPlanId" | "nextPlanId">;

export function checkedServices(project: OperationsProject, status?: PlanSelection) {
  const planId = status?.checkedPlanId ?? status?.nextPlanId ?? project.defaultPlanId ?? "original";
  const local = project.launchPlans?.some(p => p.id === planId && p.target.type === "local");
  return (project.services ?? []).filter(s => s.launch ? s.launch.planId === planId : !local || s.checkOnly);
}

export function projectVisitUrl(project: OperationsProject, status?: OperationsStatus) {
  const websites = (project.services ?? []).filter(s => s.url && !s.checkOnly);
  // A project-wide link stays fixed unless it belongs to a different environment.
  if (project.url && !websites.some(s => s.url === project.url)) return project.url;
  const current = new Set(checkedServices(project, status)
    .filter(s => s.url && !s.checkOnly).map(s => s.url));
  if (project.url && current.has(project.url)) return project.url;
  return current.size === 1 ? [...current][0] : undefined;
}

export function checkedPorts(project: OperationsProject, status?: PlanSelection) {
  const planId = status?.checkedPlanId ?? status?.nextPlanId ?? project.defaultPlanId;
  if (project.launchPlans?.some(p => p.id === planId && p.target.type === "local")) return [];
  const services = checkedServices(project, status);
  return project.ports.filter(port => !project.services?.some(s => s.port === port) || services.some(s => s.port === port));
}

export function planPorts(project: OperationsProject, checkedPlanId: string) {
  const selection = { checkedPlanId };
  return [...new Set([...checkedPorts(project, selection), ...checkedServices(project, selection).map(s => s.port)])];
}

export function healthSummary(project: OperationsProject, status?: OperationsStatus): { text: string; healthy: boolean } {
  const services = checkedServices(project, status);
  const ports = [...new Set([...checkedPorts(project, status), ...services.map((s) => s.port)])];
  if (!ports.length) return { text: tr("未配置", "Unconfigured"), healthy: false };
  if (!status || ports.some((port) => !status.ports.some((p) => p.port === port))
    || services.some((s) => s.health && !probeForService(s, status))) return { text: tr("待检查", "Pending"), healthy: false };
  if (ports.some((port) => !status.ports.find((p) => p.port === port)?.reachable)
    || services.some((s) => s.health && !probeForService(s, status)?.healthy)) return { text: tr("检查异常", "Check failed"), healthy: false };
  if (status.readiness === "failed") return { text: tr("检查异常", "Check failed"), healthy: false };
  if (status.readiness === "unknown") return { text: tr("归属待确认", "Unknown owner"), healthy: false };
  const httpCount = services.filter((s) => s.health).length;
  return { text: httpCount ? httpCount === services.length && !project.ports.length ? tr("HTTP 检查通过", "HTTP passed") : tr("HTTP / TCP 通过", "HTTP / TCP passed") : tr("端口可用", "Port ready"), healthy: true };
}
export function canStop(status?: OperationsStatus): boolean {
  return Boolean(status && (status.activeSessions > 0 || (status.run && ["pending", "running", "waiting"].includes(status.run.status))));
}
export function parsePorts(text: string): number[] {
  if (!text.trim()) return [];
  const parts = text.split(/[,，\s]+/).filter(Boolean);
  if (parts.length > 8 || parts.some((p) => !/^\d+$/.test(p) || Number(p) < 1 || Number(p) > 65535)) throw new Error(tr("请输入最多 8 个有效端口（1–65535）", "Enter up to 8 valid ports (1–65535)"));
  return [...new Set(parts.map(Number))];
}
