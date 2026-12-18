import { t as tr } from "../i18n";
import { invoke } from "@tauri-apps/api/core";
import type { ProjectProfile } from "@/builtins/projecttasks/storage";
import type { WorkflowDefinition } from "@/types/actions";
import type { LaunchPlan } from "./launchPlans";
import { sameLocalSource, type LocalPlan } from "./localLaunch";
import type { OperationsProject } from "./model";

function absoluteDirectory(path?: string): path is string {
  return Boolean(path && path === path.trim() && !/[\r\n\0]/.test(path)
    && /^(?:\/[^/]|[A-Za-z]:[\\/][^\\/]|\\\\[^\\]+\\[^\\])/.test(path)
    && !path.split(/[\\/]/).some(segment => segment === ".." || segment === "."));
}

// Older workflows have no cwd field. Only accept a leading, literal cd.
function literalDirectory(script: string) {
  const command = script.trimStart();
  const match = /^cd[ \t]+(?:--[ \t]+)?(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"';&]+))[ \t]*(?=&&|;|\r?\n|$)/.exec(command);
  if (!match || /\b(?:cd|pushd|popd)\b/.test(command.slice(match[0].length))) return;
  const path = match[1] ?? match[2] ?? match[3];
  if (!path || !/^\/[\p{L}\p{N}_.@/ +\-]+$/u.test(path) || path === "/path/to/project") return;
  return path;
}

export async function projectTaskDirectories(
  project: OperationsProject, plan: LaunchPlan | undefined, workflows: WorkflowDefinition[],
): Promise<string[]> {
  const directories = new Set<string>();
  const add = (path?: string) => { if (absoluteDirectory(path)) directories.add(path.replace(/[\\/]+$/, "")); };
  const target = plan?.target;
  const bound = project.services?.filter(s => s.launch && s.launch.planId === plan?.id) ?? [];

  if (plan && target?.type === "local") {
    const catalog = await invoke<LocalPlan[]>("local_launch_catalog", { catalog: target.catalog });
    const source = catalog.find(item => sameLocalSource(plan, item));
    if (!source || source.digest !== target.digest ||
        bound.length !== source.services.reduce((count, s) => count + s.ports.length, 0) ||
        source.services.some(s => s.ports.some(port => !bound.some(b => b.port === port &&
          b.launch?.stepId === s.stepId && b.launch.worktree === s.worktree)))) {
      throw new Error(tr("本机方案或服务目录已变更，请核对后重新导入", "Local plan or service directory changed. Review and import again."));
    }
    for (const service of source.services) add(service.worktree);
    return [...directories];
  }

  const profileIds = new Set<string>();
  if (target?.type === "task") profileIds.add(target.projectId);
  if (target?.type === "workflow") {
    const workflow = workflows.find(w => w.id === target.workflowId);
    for (const { id, enabled, action } of workflow?.steps ?? []) {
      if (!enabled) continue;
      if (action.type === "project_task") profileIds.add(action.projectId);
      if (action.type === "script") {
        const services = bound.filter(s => s.launch?.stepId === id);
        for (const service of services) add(service.launch?.worktree);
        if (!services.length && !action.file) add(literalDirectory(action.content));
      }
    }
  }
  if (profileIds.size) {
    const profiles = await invoke<ProjectProfile[]>("list_project_profiles");
    for (const profile of profiles) {
      if (profileIds.has(profile.id) && profile.status === "ready") add(profile.root);
    }
  } else if (!directories.size) {
    add(project.localDirectory);
  }
  return [...directories];
}
