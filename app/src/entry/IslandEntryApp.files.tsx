import { Button } from "@/components/ui/controls";
import type { DragDropEvent } from "@tauri-apps/api/webview";
import { Archive, Check, Files, FolderKanban, Star, X } from "lucide-react";
import { hub, type Mode } from "@/builtins/filehub/api";

const destinations = [
  { mode: "archive", label: "智能归档", detail: "默认 · 复制分类", hint: "松开以智能归档", icon: Archive },
  { mode: "favorite", label: "常用文件", detail: "仅保存引用", hint: "松开以收藏原件", icon: Star },
  { mode: "project", label: "项目资料", detail: "按项目归档", hint: "松开后选择项目", icon: FolderKanban },
  { mode: "temporary", label: "暂存区", detail: "稍后拖出", hint: "松开以暂存原件", icon: Files },
] as const;

type Position = { x: number; y: number };

// Wry on macOS forwards NSDraggingInfo.draggingLocation in window points,
// including on Retina displays. The compact island and header always archive.
export function modeAt({ x, y }: Position, width: number): Mode {
  if (width < 200 || y < 24 || y >= 88 || x < 0 || x >= width) return "archive";
  return destinations[Math.floor(x * destinations.length / width)].mode;
}

export type FilePanel =
  | { type: "drag"; count: number; mode: Mode }
  | { type: "project"; paths: string[]; projects: string[]; warning?: string }
  | { type: "saving"; message: string }
  | { type: "result"; message: string; error?: string; undo?: string; view?: string };

export function createFileTransfers(
  render: (panel: FilePanel | null) => void,
  pin: (pinned: boolean) => void,
) {
  let panel: FilePanel | null = null;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let count = 0;
  let previous: FilePanel | null = null;
  let skipped = 0;

  function present(next: FilePanel | null) {
    if (disposed) return;
    clearTimeout(timer);
    if (next?.type === "drag" && panel?.type === "result") previous = panel;
    if (next?.type !== "drag") previous = null;
    if (skipped && next?.type === "result") {
      next.error = [next.error, "忙碌期间另有 " + skipped + " 个文件未收录，请重新拖入"].filter(Boolean).join(" · ");
      skipped = 0;
    }
    const pinChanged = !!panel !== !!next;
    panel = next;
    render(next);
    if (pinChanged) pin(!!next);
    if (next?.type === "result") timer = setTimeout(dismiss, next.undo || next.error ? 8000 : 2500);
  }

  function dismiss() {
    if (panel?.type !== "saving") present(null);
  }

  function failure(error: unknown) {
    present({ type: "result", message: "文件操作失败", error: String(error) });
  }

  async function save(paths: string[], mode: Mode, project = "") {
    present({ type: "saving", message: "正在收录 " + paths.length + " 个文件…" });
    try {
      const result = await hub.add(paths, mode, project);
      const title = paths.length === 1 ? paths[0].split("/").pop() : "";
      present({
        type: "result", message: [title, result.message || "未收录文件"].filter(Boolean).join(" · "),
        view: project ? "project:" + project : mode,
        error: result.errors.join(" · "), undo: result.undo,
      });
    } catch (error) { failure(error); }
  }

  async function chooseProject(paths: string[]) {
    present({ type: "saving", message: "正在读取项目…" });
    try {
      const projects = [...new Set((await hub.state()).projects.filter(Boolean))];
      if (projects.length) present({ type: "project", paths, projects });
      else present({ type: "result", message: "未收录文件", error: "请先在工作台添加项目" });
    } catch (error) { failure(error); }
  }

  return {
    async handle(event: DragDropEvent, width: number) {
      if (disposed) return;
      if (panel?.type === "saving" || panel?.type === "project") {
        if (event.type === "drop") {
          if (panel.type === "saving") skipped += event.paths.length;
          else present({ ...panel, warning: "请先选择项目，再拖入其他文件" });
        }
        return;
      }
      if (event.type === "leave") {
        count = 0;
        if (panel?.type === "drag") present(previous);
        return;
      }
      const mode = modeAt(event.position, width);
      if (event.type !== "drop") {
        if (event.type === "enter") count = event.paths.length;
        if (count && (panel?.type !== "drag" || panel.mode !== mode || panel.count !== count)) {
          present({ type: "drag", count, mode });
        }
        return;
      }
      count = 0;
      if (!event.paths.length) {
        present({ type: "result", message: "没有收到文件", error: "请先将文件保存到本机" });
        return;
      }
      if (mode === "project") await chooseProject(event.paths);
      else await save(event.paths, mode);
    },
    select(project: string) {
      if (panel?.type === "project" && panel.projects.includes(project)) return save(panel.paths, "project", project);
    },
    async undo() {
      if (panel?.type !== "result" || !panel.undo) return;
      const token = panel.undo;
      present({ type: "saving", message: "正在撤销…" });
      try {
        await hub.undo(token);
        present({ type: "result", message: "已撤销收录" });
      } catch (error) { failure(error); }
    },
    dismiss,
    failure,
    dispose() {
      disposed = true;
      clearTimeout(timer);
    },
  };
}

export function FileTransferPanel({ panel, transfers, open }: {
  panel: FilePanel;
  transfers: ReturnType<typeof createFileTransfers>;
  open: (view: string) => void;
}) {
  if (panel.type === "drag") return (
    <div className="island-files">
      <div className="island-files-title" role="status" aria-atomic="true">
        {panel.count} 个文件
        <strong>{destinations.find(item => item.mode === panel.mode)?.hint}</strong>
      </div>
      <div className="island-destinations">
        {destinations.map(({ mode, label, detail, icon }) => {
          const selected = panel.mode === mode;
          const Icon = selected ? Check : icon;
          return (
            <div key={mode} data-selected={selected}>
              <span><Icon size={16} aria-hidden="true" />{label}</span>
              <small>{detail}</small>
            </div>
          );
        })}
      </div>
    </div>
  );
  if (panel.type === "saving") return <div className="island-files-message" role="status">{panel.message}</div>;
  if (panel.type === "project") return (
    <div className="island-files">
      <div className="island-files-title">
        {panel.warning || "将 " + panel.paths.length + " 个文件归档到项目"}
        <Button variant="plain" onClick={transfers.dismiss}>取消</Button>
      </div>
      <div className="island-projects">
        {panel.projects.map(project => (
          <Button variant="plain" key={project} title={project} onClick={() => void transfers.select(project)}>{project}</Button>
        ))}
      </div>
    </div>
  );
  return (
    <div className="island-files-message" role={panel.error ? "alert" : "status"}>
      {!panel.error && <Check size={18} />}
      <div>
        <strong title={panel.message}>{panel.message}</strong>
        {panel.error && <small title={panel.error}>{panel.error}</small>}
      </div>
      {panel.undo && <Button variant="plain" onClick={() => void transfers.undo()}>撤销</Button>}
      <Button variant="plain" onClick={() => open(panel.view || "recent")}>文件库</Button>
      <Button variant="plain" aria-label="关闭提示" onClick={transfers.dismiss}><X size={14} /></Button>
    </div>
  );
}
