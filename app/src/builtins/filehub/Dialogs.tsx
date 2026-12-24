import { nativeMessage } from "@/nativeMessage";
import { kindLabel } from "./model";
import { t as trUi } from "../../i18n";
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
      catch (e) { setError(nativeMessage(e)); }
      finally { setBusy(false); }
    }}>
      <h2>{title}</h2>
      <fieldset disabled={busy}>{children}</fieldset>
      {error && <p role="alert">{error}</p>}
      <footer>
        <Button onClick={cancel} disabled={busy}>{trUi("取消", "Cancel")}</Button>
        <Button type="submit" disabled={busy || disabled} variant={danger ? "danger" : "primary"}>
          {busy ? trUi("处理中…", "Working…") : action}
        </Button>
      </footer>
    </form>
  </Modal>;
}

function ProjectField({ projects, value, change }: { projects: string[]; value: string; change: (s: string) => void }) {
  return <label>{trUi("所属项目", "Project")}<Input placeholder={trUi("输入或选择项目", "Enter or choose a project")} list="fh-projects" value={value} onChange={e => change(e.target.value)}/>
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
      const path = await open({ directory: true, title: archive ? trUi("选择归档位置", "Choose archive destination") : trUi("添加自动发现目录", "Add watched folder") });
      if (!path) return;
      if (archive) set({ ...settings, root: path });
      else if (!folders.some(f => f.path === path)) set({ ...settings, folders: [...folders, { path, source: "", project: "" }] });
    } catch (e) { setError(nativeMessage(e)); }
  }
  return <Sheet title={trUi("文件库设置", "Library settings")} action={trUi("保存设置", "Save settings")} cancel={cancel} submit={() => save(settings)}>
    <strong>{trUi("新文件归档位置", "Archive destination")}</strong>
    <div className="fh-line"><span title={root} className="fh-path">{root}</span>
      <Button density="compact" onClick={() => choose(true)}>{trUi("更改位置", "Change location")}</Button>
    </div>
    <div className="fh-line"><strong>{trUi("自动发现", "Auto-discovery")}</strong>
      <Button density="compact" onClick={() => choose(false)}><FolderPlus size={15}/>{trUi("添加目录", "Add folder")}</Button>
    </div>
    <p>{trUi("选择下载、桌面或项目输出目录。只为目录里的文件建立本机索引，原件留在原处。", "Choose Downloads, Desktop or a project folder to index locally. Originals stay in place.")}</p>
    {folders.map((folder, i) => {
      const update = (field: "project" | "source", value: string) => set({ ...settings,
        folders: folders.map(item => item === folder ? { ...folder, [field]: value } : item) });
      return <div key={folder.path} className="fh-folder">
        <div title={folder.path} className="fh-path">{folder.path}</div>
        <div className="fh-line">
          <Input density="compact" placeholder={trUi("来源，如微信", "Source, e.g. WeChat")} aria-label={trUi(`目录 ${i + 1} 来源`, `Folder ${i + 1} source`)} value={folder.source} onChange={e => update("source", e.target.value)}/>
          <Input density="compact" placeholder={trUi("关联项目", "Link project")} aria-label={trUi(`目录 ${i + 1} 项目`, `Folder ${i + 1} project`)} list="fh-projects" value={folder.project} onChange={e => update("project", e.target.value)}/>
          <Button density="compact" variant="ghost" aria-label={trUi("停止监听 ", "Stop watching ") + folder.path} title={trUi("停止监听", "Stop watching")} onClick={() => set({ ...settings, folders: folders.filter(f => f !== folder) })}><X size={15}/></Button>
        </div>
      </div>;
    })}
    <datalist id="fh-projects">{projects.map(p => <option key={p} value={p}/>)}</datalist>
    {error && <p role="alert">{error}</p>}
    <strong>{trUi("本地内容分析", "Local analysis")}</strong>
    <p>{trUi("在本机索引文本、PDF 和 Office Open XML（DOCX、XLSX、PPTX）。仅处理 32 MB 以内的文件，每份最多提取 128 KiB 文本。", "Index text, PDFs and Office documents locally. Up to 32 MB per file and 128 KiB of extracted text.")}</p>
    <Switch label={trUi("文档全文检索", "Full-text search")} checked={settings.content} onCheckedChange={content =>
      set({ ...settings, content, ocr: content && settings.ocr, ai: content && settings.ai })}/>
    <Switch label={trUi("图片和扫描版 PDF 文字识别（OCR）", "OCR for images and scanned PDFs")} disabled={!settings.content} checked={settings.ocr} onCheckedChange={ocr => set({ ...settings, ocr })}/>
    <Switch label={trUi("自动摘要和分类", "Auto-summary and classification")} disabled={!settings.content} checked={settings.ai} onCheckedChange={ai => set({ ...settings, ai })}/>
    <p>{trUi("根据中英文关键词提取原文中的关键句，并自动添加主题标签。", "Extract key sentences using Chinese and English keywords and assign topic tags.")}</p>
  </Sheet>;
}

const instructions: Record<Mode, string> = {
  archive: trUi("按日期和类型复制到归档目录，保留原件。", "Copy to the archive by date and type. Keep originals."),
  favorite: trUi("收藏文件原路径，便于随时打开。", "Bookmark files at their original locations."),
  temporary: trUi("将文件引用放入暂存区，可以多选后一起拖出。", "Stage file references to drag out together."),
  project: trUi("关联项目并归档，保留原件。", "Link to a project and archive a copy."),
};
export function ImportSheet({ paths, projects, mode, project, submit, cancel }: {
  paths: string[]; projects: string[]; mode: Mode; project: string;
  submit: (mode: Mode, project: string) => Promise<void>; cancel: () => void;
}) {
  const [target, setTarget] = useState<Mode>(mode);
  const [name, setName] = useState(project);
  return <Sheet title={trUi(`收录 ${paths.length} 个文件`, `Add ${paths.length} files`)} action={trUi("收录", "Add")} cancel={cancel}
    submit={() => submit(target, target === "project" ? name.trim() : "")}
    disabled={target === "project" && !name.trim()}>
    <div className="fh-paths">{paths.map(path => <div key={path} className="fh-path" title={path}>{path}</div>)}</div>
    <Select aria-label={trUi("收录方式", "Import mode")} value={target} onValueChange={v => setTarget(v as Mode)}>
      <option value="archive">{trUi("智能归档", "Smart archive")}</option><option value="favorite">{trUi("我的收藏", "Favorites")}</option>
      <option value="project">{trUi("项目资料", "Project files")}</option><option value="temporary">{trUi("暂存区", "Staging")}</option>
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
  const date = (t: number) => t ? new Date(t).toLocaleString(trUi("zh-CN", "en-US")) : "—";
  return <Sheet title={trUi("文件详情", "File details")} action={trUi("保存", "Save")} cancel={cancel} submit={async () => {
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
    {file.original && file.original !== file.path && <p className="fh-selectable">{trUi("原始位置", "Original location")}　{file.original}</p>}
    <p>{[kindLabel(file.kind), fileSize(file.size), file.archived ? trUi("归档副本", "Archived copy") : file.referenced ? trUi("引用原件", "Linked original") : trUi("原路径", "Original path"), file.missing && trUi("位置失效", "Missing"),
      file.sensitive ? trUi("敏感文件", "Sensitive file") : file.indexed && trUi("已建立内容索引", "Content indexed"), file.duplicate && trUi("重复文件", "Duplicate")].filter(Boolean).join(" · ")}</p>
    <div className="fh-fields">
      <p>{trUi("生成", "Created")}　{date(file.created)}</p><p>{trUi("修改", "Modified")}　{date(file.modified)}</p>
      <p>{trUi("收录", "Add")}　{date(file.added)}</p><p>{trUi("使用", "Used")} {file.uses} {trUi("次", " times")}　{date(file.used)}</p>
    </div>
    {!!file.relatedProjects?.length && <p>{trUi("同时关联", "Also link")}　{file.relatedProjects.join("、")}</p>}
    {file.summary && <p className="fh-selectable">{file.summary}</p>}
    <div className="fh-fields">
      <ProjectField projects={projects} value={draft.project} change={project => set({ ...draft, project })}/>
      <label>{trUi("来源", "Source")}<Input value={draft.source} onChange={e => set({ ...draft, source: e.target.value })}/></label>
      <label>{trUi("标签", "Tags")}<Input placeholder={trUi("以逗号分隔", "Comma-separated")} value={draft.tags} onChange={e => set({ ...draft, tags: e.target.value })}/></label>
      <label>{trUi("版本组", "Version group")}<Input placeholder={trUi("同名归为一组", "Group by name")} value={draft.version} onChange={e => set({ ...draft, version: e.target.value })}/></label>
    </div>
    <label>{trUi("备注", "Notes")}<TextArea rows={3} value={draft.note} onChange={e => set({ ...draft, note: e.target.value })}/></label>
  </Sheet>;
}
