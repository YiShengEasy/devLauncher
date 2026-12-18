import { t as tr } from "../i18n";
import type { WorkflowRun, WorkflowStepRun } from "@/types/actions";
import type { LaunchPlan } from "./launchPlans";

// Keep these codes aligned with RunFailure in workflow.rs. Never infer a cause
// from a terminal line, which may be unrelated or contain sensitive input.
const guidance = {
  SERVICE_CONFLICT: [tr("端口归属冲突", "Port conflict"), tr("检查占用进程的工作目录，确认它属于哪个项目，再决定是否更换端口。", "Check the process directory and project before changing ports.")],
  UNVERIFIED_ENVIRONMENT: [tr("环境身份未确认", "Environment unknown"), tr("核对占用进程使用的配置与当前方案，确认环境一致后再复用。", "Check the process configuration against this plan before reuse.")],
  SERVICE_UNHEALTHY: [tr("服务健康检查失败", "Health check failed"), tr("核对服务的健康检查地址和预期状态码，再查看对应服务日志。", "Check the health URL, expected status and service logs.")],
  DEPENDENCY_UNHEALTHY: [tr("外部依赖不可用", "Dependency unavailable"), tr("先检查依赖服务的连接与健康状态，待依赖就绪后再准备环境。", "Check dependency connectivity and health before setup.")],
  PORT_TIMEOUT: [tr("等待端口就绪超时", "Port timed out"), tr("查看启动日志，核对服务实际监听的端口与启动步骤。", "Check startup logs, listening port and launch steps.")],
  PROCESS_EXIT: [tr("进程异常退出", "Unexpected exit"), tr("查看失败步骤的输出，先处理退出前的第一条错误。", "Check the first error in the failed step.")],
  PROCESS_TIMEOUT: [tr("进程执行超时", "Process timed out"), tr("查看运行终端，检查命令是否在等待输入或依赖。", "Check the terminal for pending input or dependencies.")],
  CONFIRMATION_TIMEOUT: [tr("等待确认超时", "Confirmation timed out"), tr("再次执行时留意人工确认提示。", "Watch for the prompt on retry.")],
  PLAN_UNAVAILABLE: [tr("启动方案不可用", "Plan unavailable"), tr("在项目配置中核对工作流、项目任务和配置文件引用。", "Check workflow, task and file references.")],
  DIFFERENT_PLAN_RUNNING: [tr("正在运行其他方案", "Another plan is running"), tr("核对当前服务的方案与要启动的环境。", "Compare the active plan and target environment.")],
  LAUNCH_CHANGED: [tr("启动配置已变化", "Launch settings changed"), tr("核对当前服务与新配置，选择正确的方案后重新准备环境。", "Check the service and new configuration before restarting.")],
  WORKTREE_MISSING: [tr("找不到工作树", "Worktree missing"), tr("在项目配置中重新定位服务目录。", "Locate the service folder in project settings.")],
  PARTIAL_SERVICE_GROUP: [tr("同组服务仅部分就绪", "Some services unavailable"), tr("检查未就绪的服务，将可独立启动的服务拆成不同步骤。", "Check failed services and split independent services into separate steps.")],
  MANAGED_PROCESS_CONFLICT: [tr("托管进程冲突", "Managed process conflict"), tr("在项目配置中检查服务与启动步骤的关联。", "Check service and step links.")],
  RESTART_BLOCKED: [tr("旧服务尚未退出", "Previous service still active"), tr("检查原服务进程和端口，确认已退出后再重启。", "Check the process and port before restarting.")],
  PREPARATION_FAILED: [tr("环境准备失败", "Setup failed"), tr("核对服务检查结果和启动步骤的配置。", "Check services and launch steps.")],
  EXECUTION_FAILED: [tr("步骤执行失败", "Step failed"), tr("在本机查看终端或步骤输出，定位失败位置。", "Review terminal or step output.")],
} as const;

function inRange(n: number | undefined, min: number, max: number) {
  return n !== undefined && Number.isInteger(n) && n >= min && n <= max ? n : undefined;
}

export function failureInfo(failure: WorkflowStepRun["failure"]) {
  const code = failure && Object.hasOwn(guidance, failure.code) ? failure.code as keyof typeof guidance : undefined;
  const [reason, next] = code ? guidance[code] : [tr("缺少故障码", "Missing error code"), tr("查看本机运行记录，核对失败步骤和输出。", "Review local history and step output.")];
  const port = inRange(failure?.port, 1, 65535);
  const http = inRange(failure?.statusCode, 100, 599);
  const exit = inRange(failure?.exitCode, -2147483648, 2147483647);
  const evidence = [port && tr(`端口 ${port}`, `Port ${port}`), http && `HTTP ${http}`, exit !== undefined && tr(`退出码 ${exit}`, `Exit code ${exit}`)].filter(Boolean);
  return { reason, next, port, code, evidence };
}

export function reverifyBlock(run: WorkflowRun, plans: LaunchPlan[], runningPlanId?: string) {
  const id = run.operationsLaunch?.planId;
  const plan = plans.find(p => p.id === id);
  if (id && !plan) return tr("原启动方案已移除，请核对项目配置。", "Original plan removed. Check settings.");
  if (plan?.target.type !== "local") return tr("原方案复验仅适用于本机方案。", "Only local plans can be verified again.");
  if (!run.recipeRevision) return tr("缺少原启动版本，请核对方案后重新准备环境。", "Missing launch version. Review and run setup again.");
  if (runningPlanId && runningPlanId !== id) return tr("其他方案正在运行，暂时无法按原方案复验。", "Stop the other plan before verifying.");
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
    return [[tr(`第 ${index + 1} 步失败`, `Step ${index + 1} failed`), info.code, info.reason, ...info.evidence].filter(Boolean).join(" · ")];
  });
  const plan = identifier(run.operationsLaunch?.planId);
  const tree = identifier(run.worktreeId);
  const version = identifier(run.recipeRevision);
  return [
    "请用 DevLauncher 的 devlauncher_get_run_diagnostics 诊断这次运行，先给出证据和修复建议，暂不执行启停或部署。",
    JSON.stringify({ runId: identifier(run.id), projectId: identifier(run.operationsLaunch?.projectId) }),
    [run.status, plan && tr(`方案 ID ${plan}`, `Plan ID ${plan}`), tree && tr(`工作树 ${tree.slice(0, 12)}`, `Worktree ${tree.slice(0, 12)}`),
      version && tr(`启动版本 ${version.slice(0, 12)}`, `Version ${version.slice(0, 12)}`)].filter(Boolean).join(" · "),
    ...evidence,
    run.steps.some(s => s.externalReuse) && tr("复用外部服务，实际配置未核实。", "External service reused. Configuration unverified."),
  ].filter(Boolean).join("\n");
}
