import { Button } from "@/components/ui/controls";
import { useEffect, useState } from "react";
import { emit } from "@tauri-apps/api/event";
import { loadConfig, saveConfig } from "@/api/config";
import { WorkflowPanel } from "@/components/WorkflowPanel";
import { stageWorkflow } from "@/components/workflowContext";
import type { KeyboardConfig, WorkflowDefinition } from "@/types/actions";
import { PREVIEW_WORKFLOWS } from "./preview";
import "./project-workflow.css";

interface ProjectWorkflowEditorProps {
  workflowId?: string;
  onClose: () => void;
  onSaved: (workflowId: string) => void;
  preview: boolean;
}

export function ProjectWorkflowEditor({ workflowId, onClose, onSaved, preview }: ProjectWorkflowEditorProps) {
  const [config, setConfig] = useState<KeyboardConfig>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (preview) return;
    let disposed = false;
    setError("");
    void loadConfig().then(next => {
      if (!disposed) setConfig(next);
    }).catch(reason => { if (!disposed) setError(String(reason)); });
    return () => { disposed = true; };
  }, [preview, attempt]);

  const save = async (draft: WorkflowDefinition, isNew: boolean) => {
    if (preview || !config) throw new Error("当前无法保存步骤");
    const saved = await saveConfig(config, stageWorkflow(config, draft, isNew));
    setConfig(saved);
    await emit("workflow-config-saved", { revision: saved.revision }).catch(console.error);
    onSaved(draft.id);
  };

  if (!preview && !config) {
    return <div className="ops-empty">
      {error ? <>
        <p role="alert">{error}</p>
        <Button onClick={() => setAttempt(value => value + 1)}>重新载入</Button>
      </> : <p role="status">正在读取启动步骤…</p>}
      <Button onClick={onClose}>返回</Button>
    </div>;
  }

  return <WorkflowPanel
    workflows={preview ? PREVIEW_WORKFLOWS : config?.workflows ?? []}
    workflowId={workflowId}
    onClose={onClose}
    onSave={save}
    preview={preview}
  />;
}
