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
  const allowed = async () => !dirty || await confirm({ title: "放弃未保存修改", message: `${project.name}\n${loaded?.path}\n未保存的修改将丢失。`, confirmLabel: "放弃修改" });
  const close = async () => { if (!busy && await allowed()) onClose(); };
  const request = async (action: () => Promise<unknown>) => {
    if (lock.current) return; lock.current = true; setBusy(true); setError(""); setNotice("");
    try { await action(); } catch (e) { setError(String(e)); } finally { lock.current = false; setBusy(false); }
  };
  const list = async (path: string) => {
    const result = await invoke<{ entries: Entry[]; truncated: boolean }>("operations_files_list", { projectId: project.id, directory: path });
    setEntries(result.entries); setTruncated(result.truncated); setDirectory(path);
    return result.entries;
  };
  const load = async (path: string, expectedRoot?: string) => {
    const content = await invoke<Content>("operations_config_read", { projectId: project.id, file: path });
    if (expectedRoot && (content.root !== expectedRoot || content.path !== path)) {
      throw new Error("项目目录或配置文件已变化，请重新打开。");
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
      if (!file || file.path !== initialFile.path) throw new Error("配置来源已变化，请返回重新核对。");
      const entries = await list(configDirectory(file));
      if (!listedConfigFile(file, entries)) throw new Error("配置文件已变更或不可用，请重新核对。");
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
      const selected = await open({ directory: true, multiple: false, title: "选择项目文件目录" });
      if (typeof selected === "string") { await onDirectory(selected); setLoaded(null); setDraft(""); setEditing(false); setBackups([]); setDirectory(""); }
    });
  };
  const save = async (backup?: Backup) => {
    if (!loaded) return;
    const confirmed = await confirm({ title: backup ? "恢复配置文件" : "保存配置文件", message: `本机 · ${project.environment ?? "local"} · ${project.name}\n${project.localDirectory}/${loaded.path}\n${backup ? `恢复版本：${backup.id}\n` : ""}将覆盖文件内容，当前磁盘版本会先备份。`, confirmLabel: backup ? "备份并恢复" : "备份并保存" });
    if (!confirmed) return;
    await request(async () => {
      await invoke(backup ? "operations_config_restore" : "operations_config_save", { projectId: project.id, file: loaded.path, expectedRoot: loaded.root, expectedHash: loaded.contentHash, ...(backup ? { backupId: backup.id } : { content: draft }) });
      await load(loaded.path); await list(directory); setNotice(backup ? "已恢复，恢复前版本已备份" : "已保存，原版本已备份");
    });
  };
  return <div ref={panel} tabIndex={-1} className="ops-files" role="region" aria-label="项目文件">
    <header>
      <ThemedIcon kind="folder" size={20} classic={<FolderOpen size={20} />} /><strong>{project.name} · 文件与配置</strong>
      <Button title="选择项目目录" aria-label="选择项目目录" disabled={preview || busy} onClick={() => void choose()}><FolderOpen size={18} /></Button>
      <Button aria-label="返回服务" title="返回服务" disabled={busy} onClick={() => void close()}><X size={19} /></Button>
    </header>
    <div className="ops-files-path">{project.localDirectory || "未配置项目目录"}{preview && " · 浏览器预览不访问本机文件"}</div>
    {error && <p className="ops-error" role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    <div className="ops-files-body"><nav aria-label="项目文件目录"><div className="ops-files-toolbar"><Button title="上级目录" aria-label="上级目录" disabled={!directory || busy} onClick={() => void request(() => list(directory.split("/").slice(0, -1).join("/")))}><ArrowUp size={16} /></Button><code>{directory || "/"}</code><Button title="刷新目录" aria-label="刷新目录" disabled={!project.localDirectory || busy || preview} onClick={() => void request(() => list(directory))}><RefreshCw size={16} /></Button></div>
      {truncated && <p role="status">目录超过 2000 项，仅显示部分结果</p>}
      {entries.map((entry) => <Button variant="plain" key={entry.path} className="ops-file-row" title={entry.path} disabled={busy}
        aria-pressed={!entry.directory && loaded?.path === entry.path}
        onClick={() => void (async () => { if (entry.directory || await allowed()) await request(() => entry.directory ? list(entry.path) : load(entry.path)); })()}>
        {entry.directory ? folderIcon : fileIcon}<span>{entry.name}</span>{!entry.directory && <small>{entry.size} B</small>}
      </Button>)}
      {!entries.length && !busy && <p className="ops-muted">{project.localDirectory ? "目录为空" : "请选择项目目录"}</p>}
    </nav><section aria-label="配置内容">{loaded ? <><div className="ops-files-toolbar"><strong>{loaded.path}</strong><Button disabled={busy} onClick={() => void (async () => { if (editing) { if (await allowed()) { setDraft(loaded.content); setEditing(false); } } else setEditing(true); })()}>{editing ? "取消编辑" : "编辑原文"}</Button><Button variant="primary" disabled={!dirty || busy} onClick={() => void save()}><Save size={16} />保存</Button><Button title="重新读取文件" aria-label="重新读取文件" disabled={busy} onClick={() => void (async () => { if (await allowed()) await request(() => load(loaded.path)); })()}><RefreshCw size={16} /></Button></div>
      {loaded.sensitiveCount > 0 && <p className="ops-muted">{editing ? "正在编辑含敏感字段的原文" : `已遮罩 ${loaded.sensitiveCount} 个可能的敏感字段`}</p>}
      {editing ? <TextArea aria-label="配置文件原文" spellCheck={false} value={draft} disabled={busy} onChange={(e) => setDraft(e.target.value)} /> : <pre>{loaded.maskedContent}</pre>}
      <details><summary><History size={15} />备份版本（{backups.length}）</summary>{backups.map((backup) => <div className="ops-backup" key={backup.id}><span>{new Date(Number(backup.id.split("-")[0])).toLocaleString()} · {backup.size} B</span><Button disabled={busy} onClick={() => void save(backup)}>恢复</Button></div>)}</details></> : <div className="ops-empty">选择配置文件</div>}</section></div>
    {dialog}
  </div>;
}
