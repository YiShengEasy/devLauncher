import { nativeMessage } from "@/nativeMessage";
import { t as tr } from "../i18n";
import { Button, TextArea, isSelectPopupTarget } from "@/components/ui/controls";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { ArrowUp, File, Folder, FolderOpen, RefreshCw, Save, X, History } from "lucide-react";
import { useConfirmDialog } from "@/components/ConfirmDialog";
import { ThemedIcon } from "@/icons/ThemedIcon";
import type { OperationsProject } from "./model";
import { configDirectory, currentLocalSource, listedConfigFile, localConfigFile, type LocalConfigFile } from "./localLaunch";
import "./project-files.css";

const folderIcon = <ThemedIcon kind="folder" size={17} classic={<Folder size={17} />} />;
const fileIcon = <ThemedIcon kind="file" size={17} classic={<File size={17} />} />;

interface Entry { name: string; path: string; directory: boolean; size: number }
interface Content { root: string; path: string; content: string; maskedContent: string; contentHash: string; sensitiveCount: number }
interface Backup { id: string; size: number }

interface ProjectFilesProps {
  project: OperationsProject;
  preview: boolean;
  initialFile?: LocalConfigFile;
  onDirectory: (root: string) => Promise<void>;
  onClose: () => void;
}

export function ProjectFiles({ project, preview, initialFile, onDirectory, onClose }: ProjectFilesProps) {
  const [directory, setDirectory] = useState("");
  const [entries, setEntries] = useState<Entry[]>([]);
  const [loaded, setLoaded] = useState<Content | null>(null);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(false);
  const [backups, setBackups] = useState<Backup[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [truncated, setTruncated] = useState(false);
  const lock = useRef(false), panel = useRef<HTMLDivElement>(null);
  const { confirm, dialog } = useConfirmDialog();
  const dirty = editing && loaded?.content !== draft;
  const allowed = async () => !dirty || await confirm({ title: tr("放弃未保存修改", "Discard changes"), message: tr(`${project.name}\n${loaded?.path}\n未保存的修改将丢失。`, `${project.name}\n${loaded?.path}\nUnsaved changes will be lost.`), confirmLabel: tr("放弃修改", "Discard changes") });
  const close = async () => { if (!busy && await allowed()) onClose(); };
  const request = async (action: () => Promise<unknown>) => {
    if (lock.current) return; lock.current = true; setBusy(true); setError(""); setNotice("");
    try { await action(); } catch (e) { setError(nativeMessage(e)); } finally { lock.current = false; setBusy(false); }
  };
  const list = async (path: string) => {
    const result = await invoke<{ entries: Entry[]; truncated: boolean }>("operations_files_list", { projectId: project.id, directory: path });
    setEntries(result.entries); setTruncated(result.truncated); setDirectory(path);
    return result.entries;
  };
  const compare = (backup: Backup) => request(async () => {
    if (!loaded) return;
    const rows = await invoke<string[]>("operations_env_changes", {
      projectId: project.id, file: loaded.path, expectedRoot: loaded.root,
      expectedHash: loaded.contentHash, backupId: backup.id,
    });
    const label = new Date(Number(backup.id.split("-")[0])).toLocaleString();
    setNotice(label + " · " + (rows.length
      ? tr("备份 → 当前（+ 新增，− 删除，~ 修改）","Backup → Current (+ added, − removed, ~ changed)") + " " +
        rows.slice(0,12).join(" · ") + (rows.length > 12 ? tr(` …共 ${rows.length} 项`,` …${rows.length} total`) : "")
      : tr("未发现变量变更","No variable changes found")));
  });
  const load = async (path: string, expectedRoot?: string) => {
    const content = await invoke<Content>("operations_config_read", { projectId: project.id, file: path });
    if (expectedRoot && (content.root !== expectedRoot || content.path !== path)) {
      throw new Error(tr("项目目录或配置文件已变化，请重新打开。", "Folder or config changed. Reopen it."));
    }
    const versions = await invoke<Backup[]>("operations_config_backups", { projectId: project.id, file: path });
    setLoaded(content); setDraft(content.content); setEditing(false); setBackups(versions);
  };
  useEffect(() => {
    if (!project.localDirectory || preview) return;
    void request(async () => {
      if (!initialFile || initialFile.projectId !== project.id || initialFile.root !== project.localDirectory) {
        await list("");
        return;
      }
      const plan = project.launchPlans?.find(item => item.id === initialFile.planId);
      const file = plan && localConfigFile(project, plan, await currentLocalSource(plan));
      if (!file || file.path !== initialFile.path) throw new Error(tr("配置来源已变化，请返回重新核对。", "Source changed. Review again."));
      const entries = await list(configDirectory(file));
      if (!listedConfigFile(file, entries)) throw new Error(tr("配置文件已变更或不可用，请重新核对。", "Config changed or unavailable."));
      await load(file.path, file.root);
    });
  }, [project.id, project.localDirectory, initialFile, preview]);
  useEffect(() => { panel.current?.focus(); }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (isSelectPopupTarget(e.target)) return;
      if (dialog || e.defaultPrevented) return;
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); void close(); }
    };
    window.addEventListener("keydown", key, true); return () => window.removeEventListener("keydown", key, true);
  }, [busy, dirty, dialog, draft, loaded]);
  const choose = async () => {
    if (!await allowed()) return;
    await request(async () => {
      const selected = await open({ directory: true, multiple: false, title: tr("选择项目文件目录", "Select project folder") });
      if (typeof selected === "string") { await onDirectory(selected); setLoaded(null); setDraft(""); setEditing(false); setBackups([]); setDirectory(""); }
    });
  };
  const save = async (backup?: Backup) => {
    if (!loaded) return;
    const confirmed = await confirm({ title: backup ? tr("恢复配置文件", "Restore config") : tr("保存配置文件", "Save config"), message: `本机 · ${project.environment ?? "local"} · ${project.name}\n${project.localDirectory}/${loaded.path}\n${backup ? tr(`恢复版本：${backup.id}\n`, `Restore version: ${backup.id}\n`) : ""}将覆盖文件内容，当前磁盘版本会先备份。`, confirmLabel: backup ? tr("备份并恢复", "Back up and restore") : tr("备份并保存", "Back up and save") });
    if (!confirmed) return;
    await request(async () => {
      await invoke(backup ? "operations_config_restore" : "operations_config_save", { projectId: project.id, file: loaded.path, expectedRoot: loaded.root, expectedHash: loaded.contentHash, ...(backup ? { backupId: backup.id } : { content: draft }) });
      await load(loaded.path); await list(directory); setNotice(backup ? tr("已恢复，恢复前版本已备份", "Restored with backup") : tr("已保存，原版本已备份", "Saved with backup"));
    });
  };
  return <div ref={panel} tabIndex={-1} className="ops-files" role="region" aria-label={tr("项目文件", "Project files")}>
    <header>
      <ThemedIcon kind="folder" size={20} classic={<FolderOpen size={20} />} /><strong>{project.name} {tr("· 文件与配置", "· Files & config")}</strong>
      <Button title={tr("选择项目目录", "Choose folder")} aria-label={tr("选择项目目录", "Choose folder")} disabled={preview || busy} onClick={() => void choose()}><FolderOpen size={18} /></Button>
      <Button aria-label={tr("返回服务", "Back to services")} title={tr("返回服务", "Back to services")} disabled={busy} onClick={() => void close()}><X size={19} /></Button>
    </header>
    <div className="ops-files-path">{project.localDirectory || tr("未配置项目目录", "No project folder")}{preview && tr(" · 浏览器预览不访问本机文件", " · Local files unavailable in preview")}</div>
    {error && <p className="ops-error" role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    <div className="ops-files-body"><nav aria-label={tr("项目文件目录", "Project folder")}><div className="ops-files-toolbar"><Button title={tr("上级目录", "Parent folder")} aria-label={tr("上级目录", "Parent folder")} disabled={!directory || busy} onClick={() => void request(() => list(directory.split("/").slice(0, -1).join("/")))}><ArrowUp size={16} /></Button><code>{directory || "/"}</code><Button title={tr("刷新目录", "Refresh folder")} aria-label={tr("刷新目录", "Refresh folder")} disabled={!project.localDirectory || busy || preview} onClick={() => void request(() => list(directory))}><RefreshCw size={16} /></Button></div>
      {truncated && <p role="status">{tr("目录超过 2000 项，仅显示部分结果", "Showing first 2000 items")}</p>}
      {entries.map((entry) => <Button variant="plain" key={entry.path} className="ops-file-row" title={entry.path} disabled={busy}
        aria-pressed={!entry.directory && loaded?.path === entry.path}
        onClick={() => void (async () => { if (entry.directory || await allowed()) await request(() => entry.directory ? list(entry.path) : load(entry.path)); })()}>
        {entry.directory ? folderIcon : fileIcon}<span>{entry.name}</span>{!entry.directory && <small>{entry.size} B</small>}
      </Button>)}
      {!entries.length && !busy && <p className="ops-muted">{project.localDirectory ? tr("目录为空", "Empty folder") : tr("请选择项目目录", "Select project folder")}</p>}
    </nav><section aria-label={tr("配置内容", "Config content")}>{loaded ? <><div className="ops-files-toolbar"><strong>{loaded.path}</strong><Button disabled={busy} onClick={() => void (async () => { if (editing) { if (await allowed()) { setDraft(loaded.content); setEditing(false); } } else setEditing(true); })()}>{editing ? tr("取消编辑", "Cancel edit") : tr("编辑原文", "Edit original")}</Button><Button variant="primary" disabled={!dirty || busy} onClick={() => void save()}><Save size={16} />{tr("保存", "Save")}</Button><Button title={tr("重新读取文件", "Reload file")} aria-label={tr("重新读取文件", "Reload file")} disabled={busy} onClick={() => void (async () => { if (await allowed()) await request(() => load(loaded.path)); })()}><RefreshCw size={16} /></Button></div>
      {loaded.sensitiveCount > 0 && <p className="ops-muted">{editing ? tr("正在编辑含敏感字段的原文", "Editing sensitive values") : tr(`已遮罩 ${loaded.sensitiveCount} 个可能的敏感字段`, `${loaded.sensitiveCount} sensitive fields masked`)}</p>}
      {editing ? <TextArea aria-label={tr("配置文件原文", "Original config")} spellCheck={false} value={draft} disabled={busy} onChange={(e) => setDraft(e.target.value)} /> : <pre>{loaded.maskedContent}</pre>}
      <details><summary><History size={15} />{tr("备份版本（", "Backups (")}{backups.length}）</summary>{backups.map((backup) => <div className="ops-backup" key={backup.id}><span>{new Date(Number(backup.id.split("-")[0])).toLocaleString()} · {backup.size} B</span>
        {/(^|\/)\.env(\.|$)/.test(loaded.path) && <Button disabled={busy || dirty} onClick={()=>void compare(backup)}>{tr("对比变量","Compare keys")}</Button>}
        <Button disabled={busy} onClick={() => void save(backup)}>{tr("恢复", "Restore")}</Button></div>)}</details></> : <div className="ops-empty">{tr("选择配置文件", "Select config")}</div>}</section></div>
    {dialog}
  </div>;
}
