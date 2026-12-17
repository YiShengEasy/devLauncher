import { useState, type ReactNode } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { FolderPlus, X } from "lucide-react";
import { Button, Input, Modal, Select, Switch, TextArea } from "@/components/ui/controls";
import { hub, type HubFile, type HubSettings, type Mode } from "./api";
import { fileSize } from "./model";

interface FormProps {
  title: string;
  action: string;
  cancel: () => void;
  submit: () => Promise<void>;
  children: ReactNode;
  danger?: boolean;
  disabled?: boolean;
}

export function Sheet({ title, action, cancel, submit, children, danger, disabled }: FormProps) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  return <Modal className="fh-sheet" aria-label={title} dismiss={() => { if (!busy) cancel(); }}>
    <form onSubmit={async event => {
      event.preventDefault();
      if (busy || disabled) return;
      setError("");
      setBusy(true);
      try { await submit(); cancel(); }
      catch (e) { setError(String(e)); }
      finally { setBusy(false); }
    }}>
      <h2>{title}</h2>
      <fieldset disabled={busy}>{children}</fieldset>
      {error && <p role="alert">{error}</p>}
      <footer>
        <Button onClick={cancel} disabled={busy}>取消</Button>
        <Button type="submit" disabled={busy || disabled} variant={danger ? "danger" : "primary"}>
          {busy ? "处理中…" : action}
        </Button>
      </footer>
    </form>
  </Modal>;
}

function ProjectField({ projects, value, change }: { projects: string[]; value: string; change: (s: string) => void }) {
  return <label>所属项目<Input placeholder="输入或选择项目" list="fh-projects" value={value} onChange={e => change(e.target.value)}/>
    <datalist id="fh-projects">{projects.map(p => <option key={p} value={p}/>)}</datalist>
  </label>;
}

export function Preferences({ initial, projects, cancel, save }: {
  initial: HubSettings; projects: string[]; cancel: () => void; save: (data: HubSettings) => Promise<void>;
}) {
  const [settings, set] = useState(initial);
  const [error, setError] = useState("");
  const { folders, root } = settings;
  async function choose(archive: boolean) {
    setError("");
    try {
      const path = await open({ directory: true, title: archive ? "选择归档位置" : "添加自动发现目录" });
      if (!path) return;
      if (archive) set({ ...settings, root: path });
      else if (!folders.some(f => f.path === path)) set({ ...settings, folders: [...folders, { path, source: "", project: "" }] });
    } catch (e) { setError(String(e)); }
  }
  return <Sheet title="文件库设置" action="保存设置" cancel={cancel} submit={() => save(settings)}>
    <strong>新文件归档位置</strong>
    <div className="fh-line"><span title={root} className="fh-path">{root}</span>
      <Button density="compact" onClick={() => choose(true)}>更改位置</Button>
    </div>
    <div className="fh-line"><strong>自动发现</strong>
      <Button density="compact" onClick={() => choose(false)}><FolderPlus size={15}/>添加目录</Button>
    </div>
    <p>选择下载、桌面或项目输出目录。只为目录里的文件建立本机索引，原件留在原处。</p>
    {folders.map((folder, i) => {
      const update = (field: "project" | "source", value: string) => set({ ...settings,
        folders: folders.map(item => item === folder ? { ...folder, [field]: value } : item) });
      return <div key={folder.path} className="fh-folder">
        <div title={folder.path} className="fh-path">{folder.path}</div>
        <div className="fh-line">
          <Input density="compact" placeholder="来源，如微信" aria-label={`目录 ${i + 1} 来源`} value={folder.source} onChange={e => update("source", e.target.value)}/>
          <Input density="compact" placeholder="关联项目" aria-label={`目录 ${i + 1} 项目`} list="fh-projects" value={folder.project} onChange={e => update("project", e.target.value)}/>
          <Button density="compact" variant="ghost" aria-label={"停止监听 " + folder.path} title="停止监听" onClick={() => set({ ...settings, folders: folders.filter(f => f !== folder) })}><X size={15}/></Button>
        </div>
      </div>;
    })}
    <datalist id="fh-projects">{projects.map(p => <option key={p} value={p}/>)}</datalist>
    {error && <p role="alert">{error}</p>}
    <strong>本地内容分析</strong>
    <p>在本机索引文本、PDF 和 Office Open XML（DOCX、XLSX、PPTX）。仅处理 32 MB 以内的文件，每份最多提取 128 KiB 文本。</p>
    <Switch label="文档全文检索" checked={settings.content} onCheckedChange={content =>
      set({ ...settings, content, ocr: content && settings.ocr, ai: content && settings.ai })}/>
    <Switch label="图片和扫描版 PDF 文字识别（OCR）" disabled={!settings.content} checked={settings.ocr} onCheckedChange={ocr => set({ ...settings, ocr })}/>
    <Switch label="自动摘要和分类" disabled={!settings.content} checked={settings.ai} onCheckedChange={ai => set({ ...settings, ai })}/>
    <p>根据中英文关键词提取原文中的关键句，并自动添加主题标签。</p>
  </Sheet>;
}

const instructions: Record<Mode, string> = {
  archive: "按日期和类型复制到归档目录，保留原件。",
  favorite: "收藏文件原路径，便于随时打开。",
  temporary: "将文件引用放入暂存区，可以多选后一起拖出。",
  project: "关联项目并归档，保留原件。",
};
export function ImportSheet({ paths, projects, mode, project, submit, cancel }: {
  paths: string[]; projects: string[]; mode: Mode; project: string;
  submit: (mode: Mode, project: string) => Promise<void>; cancel: () => void;
}) {
  const [target, setTarget] = useState<Mode>(mode);
  const [name, setName] = useState(project);
  return <Sheet title={`收录 ${paths.length} 个文件`} action="收录" cancel={cancel}
    submit={() => submit(target, target === "project" ? name.trim() : "")}
    disabled={target === "project" && !name.trim()}>
    <div className="fh-paths">{paths.map(path => <div key={path} className="fh-path" title={path}>{path}</div>)}</div>
    <Select aria-label="收录方式" value={target} onValueChange={v => setTarget(v as Mode)}>
      <option value="archive">智能归档</option><option value="favorite">我的收藏</option>
      <option value="project">项目资料</option><option value="temporary">暂存区</option>
    </Select>
    <p>{instructions[target]}</p>
    {target === "project" && <ProjectField projects={projects} value={name} change={setName}/>}
  </Sheet>;
}

export function Details({ file, projects, cancel, changed }: {
  file: HubFile; projects: string[]; cancel: () => void; changed: () => void;
}) {
  const originalTags = file.tags.join("，");
  const [draft, set] = useState({ project: file.project, source: file.source, tags: originalTags, version: file.version, note: file.note });
  const date = (t: number) => t ? new Date(t).toLocaleString("zh-CN") : "—";
  return <Sheet title="文件详情" action="保存" cancel={cancel} submit={async () => {
    // Editing a note shouldn't turn an inferred version group or AI labels into permanent metadata.
    const patch: Parameters<typeof hub.update>[1] = {};
    for (const key of ["project", "version", "source", "note"] as const) {
      if (draft[key] !== file[key]) patch[key] = draft[key].trim();
    }
    if (draft.tags !== originalTags) {
      patch.tags = [...new Set(draft.tags.split(/[,，;；\n]/).map(tag => tag.trim()).filter(Boolean))];
    }
    if (Object.keys(patch).length) await hub.update(file.id, patch);
    changed();
  }}>
    <strong>{file.name}</strong>
    <p className="fh-selectable">{file.path}</p>
    {file.original && file.original !== file.path && <p className="fh-selectable">原始位置　{file.original}</p>}
    <p>{[file.kind, fileSize(file.size), file.archived ? "已归档" : "原路径", file.missing && "位置失效",
      file.sensitive ? "敏感文件" : file.indexed && "已建立内容索引", file.duplicate && "重复文件"].filter(Boolean).join(" · ")}</p>
    <div className="fh-fields">
      <p>生成　{date(file.created)}</p><p>修改　{date(file.modified)}</p>
      <p>收录　{date(file.added)}</p><p>使用 {file.uses} 次　{date(file.used)}</p>
    </div>
    {!!file.relatedProjects?.length && <p>同时关联　{file.relatedProjects.join("、")}</p>}
    {file.summary && <p className="fh-selectable">{file.summary}</p>}
    <div className="fh-fields">
      <ProjectField projects={projects} value={draft.project} change={project => set({ ...draft, project })}/>
      <label>来源<Input value={draft.source} onChange={e => set({ ...draft, source: e.target.value })}/></label>
      <label>标签<Input placeholder="以逗号分隔" value={draft.tags} onChange={e => set({ ...draft, tags: e.target.value })}/></label>
      <label>版本组<Input placeholder="同名归为一组" value={draft.version} onChange={e => set({ ...draft, version: e.target.value })}/></label>
    </div>
    <label>备注<TextArea rows={3} value={draft.note} onChange={e => set({ ...draft, note: e.target.value })}/></label>
  </Sheet>;
}
