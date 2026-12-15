import type { WorkflowDefinition, WorkflowRun } from "@/types/actions";
import type { OperationsDesktop, OperationsStatus } from "./model";
const names = ["轨道监测", "告警平台", "灵感日记", "API 网关", "管理后台", "数据服务", "消息队列", "文件服务", "定时任务", "日志中心", "设备接入", "官网"];
const icons = ["train", "bell", "notebook", "network", "window", "database", "queue", "folder", "clock", "terminal", "cpu", "globe"];
const colors = ["teal", "amber", "violet", "blue", "green", "blue", "orange", "cyan", "yellow", "green", "rose", "blue"];
export const PREVIEW_WORKFLOWS: WorkflowDefinition[] = names.map((name, i) => ({ id: `demo-${i}`, name: i ? name : "启动本地项目", description: "", enabled: true, steps: [], failurePolicy: "stop", createdAt: "", updatedAt: "" }));
PREVIEW_WORKFLOWS.push(...["测试与构建", "发布到测试环境"].map((name, i) => ({ ...PREVIEW_WORKFLOWS[0], id: `extra-${i}`, name })));
export const PREVIEW_DESKTOP: OperationsDesktop = {
  revision: 0,
  projects: names.map((name, i) => ({ id: `demo-${i}`, workflowId: `demo-${i}`, name, icon: icons[i], color: colors[i], launchPlans: i === 0 ? [
    { id: "preview-local", name: "本地", target: { type: "workflow", workflowId: "demo-0" } },
    { id: "preview-test", name: "测试", target: { type: "workflow", workflowId: "extra-0" } },
  ] : [], defaultPlanId: i === 0 ? "preview-local" : undefined, group: i < 6 ? "收藏项目" : "开发服务", favorite: i < 6, ports: [], environment: "local", url: i === 0 ? "http://localhost:5173/" : "", relatedWorkflowIds: i ? [] : ["extra-0", "extra-1"], services: i ? [] : [{ name: "前端", port: 5173, url: "http://localhost:5173/" }, { name: "后端", port: 8888, url: "http://localhost:8888/" }, { name: "MySQL", port: 3306, url: "" }] })),
};
export function previewStatuses(): OperationsStatus[] {
  return PREVIEW_DESKTOP.projects.map((p, i) => {
    const stopped = [2, 5, 8, 10].includes(i);
    const run: WorkflowRun = { id: `run-${i}`, workflowId: p.workflowId, workflowName: p.name, startedAt: Date.now() - 8316000, status: stopped ? "cancelled" : i === 1 ? "failed" : "succeeded", trigger: "manual", steps: [] };
    return { projectId: p.id, run, activeSessions: stopped ? 0 : i ? 1 : 3, ports: (p.services ?? []).map((s) => ({ port: s.port, reachable: true })) };
  });
}
export const PREVIEW_LOG = "[17:32:08] [前端]   VITE ready in 428 ms\n[17:32:08] [前端]   Local: http://localhost:5173/\n[17:32:09] [后端]   Server listening on :8888\n[17:32:09] [数据库] database system is ready\n[17:32:15] [后端]   GET /health 200 12ms";
