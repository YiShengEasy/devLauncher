import { t as tr } from "../i18n";
import type { Action, BuiltinFeature } from "@/types/actions";
import { isBuiltinFeature } from "@/builtins/catalog";
import type { LauncherActionRecord } from "./actionIndex";

export interface ActionExecutorDeps {
  invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
}

export function builtinToggleCommand(feature: BuiltinFeature): string {
  if (!isBuiltinFeature(feature)) throw new Error(tr("该工具不可用，请重新绑定按键。", "Tool unavailable. Rebind this key."));
  if (feature === "operations") return "show_operations_window";
  if (feature === "clipboard") return "show_clipboard_window";
  if (feature === "screenshotai") return "show_screenshotai_window";
  return feature === "json" ? "toggle_json_helper_window" : `toggle_${feature}_window`;
}

export async function executeAction(
  action: Action,
  deps: ActionExecutorDeps,
): Promise<void> {
  if (action.type === "builtin") {
    await deps.invoke(builtinToggleCommand(action.feature));
    return;
  }

  if (action.type === "plugin") {
    await deps.invoke("open_plugin_window", {
      pluginId: action.pluginId,
      actionId: action.actionId,
    });
    return;
  }

  if (action.type === "workflow") {
    await deps.invoke("run_workflow", { workflowId: action.workflowId });
    return;
  }

  await deps.invoke("execute_action", { action });
}

export async function executeLauncherAction(
  record: LauncherActionRecord,
  deps: ActionExecutorDeps,
): Promise<void> {
  if (record.actionKind === "copy-entry") {
    if (!record.clipboardId) throw new Error(tr("找不到剪贴记录", "Clipboard item missing"));
    await deps.invoke("copy_clipboard_entry", { id: record.clipboardId });
    return;
  }
  if (record.actionKind === "copy-command") {
    if (!record.copyValue) throw new Error(tr("找不到命令内容", "Command missing"));
    await deps.invoke("set_clipboard_text", { text: record.copyValue, suppressHistory: true });
    return;
  }
  if (record.actionKind === "open-file") {
    if (!record.fileId) throw new Error(tr("找不到文件记录", "File missing"));
    await deps.invoke("hub_action", { ids: [record.fileId], action: "open" });
    return;
  }
  if (record.actionKind === "open-project") {
    if (!record.projectId) throw new Error(`Missing project for ${record.id}`);
    await deps.invoke("show_operations_window", {
      projectId: record.projectId,
      ...(record.runId ? { runId: record.runId } : record.planId ? { planId: record.planId } : {}),
    });
    return;
  }

  if (record.actionKind === "execute-action") {
    if (!record.action) throw new Error(`Missing action for ${record.id}`);
    await executeAction(record.action, deps);
    return;
  }

  if (record.actionKind === "toggle-builtin") {
    if (!record.builtinFeature) throw new Error(`Missing builtin feature for ${record.id}`);
    await deps.invoke(builtinToggleCommand(record.builtinFeature));
    return;
  }

  throw new Error(`Unsupported launcher action ${record.id}`);
}
