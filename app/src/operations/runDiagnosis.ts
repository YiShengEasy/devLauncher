import type { WorkflowRun, WorkflowStepRun } from "@/types/actions";
import type { LaunchPlan } from "./launchPlans";

// Keep these codes aligned with RunFailure in workflow.rs. Never infer a cause
// from a terminal line, which may be unrelated or contain sensitive input.
const guidance = {
  SERVICE_CONFLICT: ["端口归属冲突", "检查占用进程的工作目录，确认它属于哪个项目，再决定是否更换端口。"],
  UNVERIFIED_ENVIRONMENT: ["环境身份未确认", "核对占用进程使用的配置与当前方案，确认环境一致后再复用。"],
  SERVICE_UNHEALTHY: ["服务健康检查失败", "核对服务的健康检查地址和预期状态码，再查看对应服务日志。"],
  DEPENDENCY_UNHEALTHY: ["外部依赖不可用", "先检查依赖服务的连接与健康状态，待依赖就绪后再准备环境。"],
  PORT_TIMEOUT: ["等待端口就绪超时", "查看启动日志，核对服务实际监听的端口与启动步骤。"],
  PROCESS_EXIT: ["进程异常退出", "查看失败步骤的输出，先处理退出前的第一条错误。"],
  PROCESS_TIMEOUT: ["进程执行超时", "查看运行终端，检查命令是否在等待输入或依赖。"],
  CONFIRMATION_TIMEOUT: ["等待确认超时", "再次执行时留意人工确认提示。"],
  PLAN_UNAVAILABLE: ["启动方案不可用", "在项目配置中核对工作流、项目任务和配置文件引用。"],
  DIFFERENT_PLAN_RUNNING: ["正在运行其他方案", "核对当前服务的方案与要启动的环境。"],
  LAUNCH_CHANGED: ["启动配置已变化", "核对当前服务与新配置，选择正确的方案后重新准备环境。"],
  WORKTREE_MISSING: ["找不到工作树", "在项目配置中重新定位服务目录。"],
  PARTIAL_SERVICE_GROUP: ["同组服务仅部分就绪", "检查未就绪的服务，将可独立启动的服务拆成不同步骤。"],
  MANAGED_PROCESS_CONFLICT: ["托管进程冲突", "在项目配置中检查服务与启动步骤的关联。"],
  RESTART_BLOCKED: ["旧服务尚未退出", "检查原服务进程和端口，确认已退出后再重启。"],
  PREPARATION_FAILED: ["环境准备失败", "核对服务检查结果和启动步骤的配置。"],
  EXECUTION_FAILED: ["步骤执行失败", "在本机查看终端或步骤输出，定位失败位置。"],
} as const;

function inRange(n: number | undefined, min: number, max: number) {
  return n !== undefined && Number.isInteger(n) && n >= min && n <= max ? n : undefined;
}

export function failureInfo(failure: WorkflowStepRun["failure"]) {
  const code = failure && Object.hasOwn(guidance, failure.code) ? failure.code as keyof typeof guidance : undefined;
  const [reason, next] = code ? guidance[code] : ["缺少故障码", "查看本机运行记录，核对失败步骤和输出。"];
  const port = inRange(failure?.port, 1, 65535);
  const http = inRange(failure?.statusCode, 100, 599);
  const exit = inRange(failure?.exitCode, -2147483648, 2147483647);
  const evidence = [port && `端口 ${port}`, http && `HTTP ${http}`, exit !== undefined && `退出码 ${exit}`].filter(Boolean);
  return { reason, next, port, code, evidence };
}

export function reverifyBlock(run: WorkflowRun, plans: LaunchPlan[], runningPlanId?: string) {
  const id = run.operationsLaunch?.planId;
  const plan = plans.find(p => p.id === id);
  if (id && !plan) return "原启动方案已移除，请核对项目配置。";
  if (plan?.target.type !== "local") return "原方案复验仅适用于本机方案。";
  if (!run.recipeRevision) return "缺少原启动版本，请核对方案后重新准备环境。";
  if (runningPlanId && runningPlanId !== id) return "其他方案正在运行，暂时无法按原方案复验。";
  return undefined;
}

// A later matching run is evidence of its own result, not proof that the
// user clicked Reverify. Preflight and launch may have different workflow IDs.
export function laterRun(failure: WorkflowRun, records: WorkflowRun[]) {
  const launch = failure.operationsLaunch;
  if (failure.status !== "failed" || !launch?.projectId || !launch.planId ||
    !failure.worktreeId || !failure.recipeRevision || failure.trigger === "step") return;
  let latest: WorkflowRun | undefined;
  for (const candidate of records) {
    if (candidate.id === failure.id || candidate.trigger === "step" ||
      candidate.startedAt <= failure.startedAt || candidate.startedAt < (failure.finishedAt ?? 0) ||
      candidate.operationsLaunch?.projectId !== launch.projectId || candidate.operationsLaunch.planId !== launch.planId ||
      candidate.worktreeId !== failure.worktreeId || candidate.recipeRevision !== failure.recipeRevision) continue;
    if (!latest || candidate.startedAt > latest.startedAt) latest = candidate;
  }
  return latest;
}

function identifier(value?: string) {
  return value && /^[\w.-]{1,128}$/.test(value) ? value : undefined;
}

// Allow-list only correlation identifiers and typed failure evidence.
// Names, terminal messages, command lines and file paths are user-controlled.
export function runDiagnosis(run: WorkflowRun): string {
  const evidence = run.steps.flatMap((step, index) => {
    if (step.status !== "failed") return [];
    const info = failureInfo(step.failure);
    return [[`第 ${index + 1} 步失败`, info.code, info.reason, ...info.evidence].filter(Boolean).join(" · ")];
  });
  const plan = identifier(run.operationsLaunch?.planId);
  const tree = identifier(run.worktreeId);
  const version = identifier(run.recipeRevision);
  return [
    "请用 DevLauncher 的 devlauncher_get_run_diagnostics 诊断这次运行，先给出证据和修复建议，暂不执行启停或部署。",
    JSON.stringify({ runId: identifier(run.id), projectId: identifier(run.operationsLaunch?.projectId) }),
    [run.status, plan && `方案 ID ${plan}`, tree && `工作树 ${tree.slice(0, 12)}`,
      version && `启动版本 ${version.slice(0, 12)}`].filter(Boolean).join(" · "),
    ...evidence,
    run.steps.some(s => s.externalReuse) && "复用外部服务，实际配置未核实。",
  ].filter(Boolean).join("\n");
}
