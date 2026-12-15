import type { WorkflowRun } from "@/types/actions";

// Allow-list only correlation identifiers and typed failure evidence.
// Names, terminal messages, command lines and file paths are user-controlled.
export function runDiagnosis(run: WorkflowRun): string {
  const evidence = run.steps.flatMap((step, index) => {
    if (step.status !== "failed") return [];
    const f = step.failure;
    return [[`第 ${index + 1} 步失败`, f?.code,
      f?.port && `端口 ${f.port}`, f?.exitCode != null && `退出码 ${f.exitCode}`,
      f?.statusCode && `HTTP ${f.statusCode}`].filter(Boolean).join(" · ")];
  });
  return [
    "请用 DevLauncher 的 devlauncher_get_run_diagnostics 诊断这次运行，先给出证据和修复建议，暂不执行启停或部署。",
    JSON.stringify({ runId: run.id, projectId: run.operationsLaunch?.projectId }),
    [run.status, run.operationsLaunch?.planId && `方案 ID ${run.operationsLaunch.planId}`,
      run.worktreeId && `工作树 ${run.worktreeId.slice(0, 12)}`, run.recipeRevision && `启动版本 ${run.recipeRevision.slice(0, 12)}`].filter(Boolean).join(" · "),
    ...evidence,
    run.steps.some(s => s.externalReuse) && "复用外部服务，实际配置未核实。",
  ].filter(Boolean).join("\n");
}
