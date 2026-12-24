import { t as trUi } from "../../i18n";
import { Button, Input } from "@/components/ui/controls";
import { useEffect, useState } from "react";
import { MacWindowControls } from "@/components/MacWindowControls";
import type { WorkflowDefinition } from "@/types/actions";
import type { WorkflowImportTarget } from "./workflowImport";

interface WorkflowImportDialogProps {
  taskName: string;
  workflows: WorkflowDefinition[];
  busy: boolean;
  error: string;
  onClose: () => void;
  onConfirm: (target: WorkflowImportTarget) => void;
}

export function WorkflowImportDialog({
  taskName,
  workflows,
  busy,
  error,
  onClose,
  onConfirm,
}: WorkflowImportDialogProps) {
  const [mode, setMode] = useState<"new" | "existing">("new");
  const [name, setName] = useState(taskName);
  const [workflowId, setWorkflowId] = useState(workflows[0]?.id ?? "");

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || busy) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [busy, onClose]);

  const confirmDisabled =
    busy
    || (mode === "new" ? !name.trim() : !workflowId);

  return (
    <div
      className="theme-modal-backdrop projecttasks-workflow-import-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <div
        className="theme-dialog-surface projecttasks-workflow-import"
        role="dialog"
        aria-modal="true"
        aria-labelledby="projecttasks-workflow-import-title"
      >
        <header className="projecttasks-workflow-import-header">
          <div>
            <strong id="projecttasks-workflow-import-title">{trUi("保存任务到工作流", "Save task to workflow")}</strong>
            <span>{taskName}</span>
          </div>
          <MacWindowControls
            onClose={onClose}
            closeTitle={trUi("关闭工作流导入", "Close import")}
            showPin={false}
          />
        </header>

        <div className="projecttasks-workflow-import-body">
          <div className="projecttasks-workflow-import-modes" role="tablist" aria-label={trUi("导入方式", "Import mode")}>
            <Button variant="ghost"
              type="button"
              role="tab"
              aria-selected={mode === "new"}
              data-active={mode === "new"}
              onClick={() => setMode("new")}
            >
              {trUi("新建工作流", "New workflow")}
            </Button>
            <Button variant="ghost"
              type="button"
              role="tab"
              aria-selected={mode === "existing"}
              data-active={mode === "existing"}
              disabled={workflows.length === 0}
              onClick={() => setMode("existing")}
            >
              {trUi("加入已有工作流", "Add to existing workflow")}
            </Button>
          </div>

          {mode === "new" ? (
            <label className="projecttasks-workflow-import-field">
              <span>{trUi("工作流名称", "Workflow name")}</span>
              <Input
                autoFocus
                value={name}
                onChange={(event) => setName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !confirmDisabled) {
                    onConfirm({ type: "new", name });
                  }
                }}
              />
            </label>
          ) : (
            <div className="projecttasks-workflow-import-list" role="listbox" aria-label={trUi("已有工作流", "Existing workflow")}>
              {workflows.map((workflow) => (
                <Button variant="plain"
                  key={workflow.id}
                  type="button"
                  role="option"
                  aria-selected={workflow.id === workflowId}
                  data-active={workflow.id === workflowId}
                  onClick={() => setWorkflowId(workflow.id)}
                >
                  <span>{workflow.name}</span>
                  <small>{workflow.steps.length} {trUi("个步骤", " steps")}</small>
                </Button>
              ))}
            </div>
          )}

          {error && <div className="projecttasks-workflow-import-error">{error}</div>}
        </div>

        <footer className="projecttasks-workflow-import-footer">
          <Button type="button" onClick={onClose} disabled={busy}>{trUi("取消", "Cancel")}</Button>
          <Button variant="primary"
            type="button"
            disabled={confirmDisabled}
            onClick={() => onConfirm(
              mode === "new"
                ? { type: "new", name }
                : { type: "existing", workflowId },
            )}
          >
            {busy ? trUi("正在保存…", "Saving…") : mode === "new" ? trUi("创建并导入", "Create and import") : trUi("添加为步骤", "Add step")}
          </Button>
        </footer>
      </div>
    </div>
  );
}
