import { wrapPanelTab } from "./panelFocus";
import { Button, Input, Select, isSelectPopupTarget } from "@/components/ui/controls";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import { ArrowUp, Download, File, Folder, FolderSync, RefreshCw, Unplug, Upload, X } from "lucide-react";
import { useConfirmDialog } from "@/components/ConfirmDialog";
import { ThemedIcon } from "@/icons/ThemedIcon";
import { HOST_ENVIRONMENTS, type HostCatalog } from "./hostModel";
import "./sftp.css";

const folderIcon = <ThemedIcon kind="folder" size={18} classic={<Folder size={18} />} />;
const fileIcon = <ThemedIcon kind="file" size={18} classic={<File size={18} />} />;

interface Entry { name: string; path: string; kind: "directory" | "file" | "special"; size: number | null; modified: number | null }
interface Listing { entries: Entry[]; truncated: boolean; skipped: number }
interface Connected { sessionId: string; root: string; fingerprint: string }

export function SftpPanel({ preview, onClose }: { preview: boolean; onClose: () => void }) {
  const [catalog, setCatalog] = useState<HostCatalog | null>(null), [profileId, setProfileId] = useState("");
  const [root, setRoot] = useState("."), [method, setMethod] = useState("agent"), [secret, setSecret] = useState("");
  const [connection, setConnection] = useState<Connected | null>(null);
  const [directory, setDirectory] = useState(""), [listing, setListing] = useState<Listing | null>(null);
  const [localFile, setLocalFile] = useState(""), [uploadName, setUploadName] = useState("");
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState("");
  const [progress, setProgress] = useState<{ bytes: number; total: number } | null>(null);
  const lock = useRef(false), mounted = useRef(true), id = useRef("");
  const panel = useRef<HTMLDivElement>(null);
  const { confirm, dialog } = useConfirmDialog();
  const profile = catalog?.profiles.find((p) => p.id === profileId);
  const target = profile ? `${profile.name} · ${HOST_ENVIRONMENTS[profile.environment]} · ${profile.target.user}@${profile.target.host}:${profile.target.port}` : "";
  const request = async (action: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError(""); setNotice(""); setProgress(null);
    try { await action(); } catch (e) { if (mounted.current) setError(String(e)); }
    finally { lock.current = false; if (mounted.current) setBusy(false); }
  };
  const loadHosts = () => request(async () => {
    const result = await invoke<HostCatalog>("operations_hosts_load");
    if (mounted.current) { setCatalog(result); setProfileId(""); }
  });
  const disconnect = async () => {
    const previous = id.current;
    if (previous) await invoke("operations_sftp_disconnect", { sessionId: previous });
    id.current = ""; setConnection(null); setListing(null); setDirectory(""); setProgress(null);
  };
  const close = async () => {
    if (busy && !connection) return;
    if (connection && !await confirm({ title: busy ? "中止传输并关闭" : "断开 SFTP", message: `${target}\n${busy ? "当前请求会被中断，远端可能保留临时上传文件。" : "关闭此文件连接，不影响 SSH 终端和远端服务。"}`, confirmLabel: "断开并关闭" })) return;
    try { await disconnect(); onClose(); } catch (e) { setError(String(e)); }
  };
  useEffect(() => {
    mounted.current = true; panel.current?.focus();
    if (!preview) void loadHosts();
    let unlisten: (() => void) | undefined;
    if (!preview) void listen<{ sessionId: string; bytes: number; total: number }>("operations-sftp-progress", ({ payload }) => {
      if (payload.sessionId === id.current && mounted.current) setProgress(payload);
    }).then((fn) => { if (mounted.current) unlisten = fn; else fn(); }).catch((e) => mounted.current && setError(String(e)));
    return () => { mounted.current = false; unlisten?.(); if (id.current) void invoke("operations_sftp_disconnect", { sessionId: id.current }).catch(() => {}); };
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (isSelectPopupTarget(e.target)) return;
      if (dialog || e.defaultPrevented) return;
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); void close(); }
      wrapPanelTab(e, panel.current);
    }; window.addEventListener("keydown", key, true); return () => window.removeEventListener("keydown", key, true);
  }, [busy, dialog, connection, target]);
  const browse = async (sessionId: string, next: string) => {
    setListing(null);
    const result = await invoke<Listing>("operations_sftp_list", { sessionId, directory: next });
    if (mounted.current && sessionId === id.current) { setDirectory(next); setListing(result); }
  };
  const connect = async () => {
    if (!profile || !catalog || busy || preview) return;
    await request(async () => {
      if (profile.environment === "production" && !await confirm({ title: "连接生产主机文件系统", message: `${target}\n远程根目录：${root}`, confirmLabel: "连接" })) return;
      const auth = { method, secret: secret || null }; setSecret("");
      const result = await invoke<Connected>("operations_sftp_connect", { profileId, revision: catalog.revision, root, auth });
      if (!mounted.current) { await invoke("operations_sftp_disconnect", { sessionId: result.sessionId }); return; }
      id.current = result.sessionId; setConnection(result);
      await browse(result.sessionId, "");
    });
  };
  const upload = async () => {
    if (!connection || !localFile || !uploadName || busy) return;
    if (!await confirm({ title: "上传文件", message: `${target}\n本地：${localFile}\n远程：${connection.root}/${directory ? `${directory}/` : ""}${uploadName}\n不会覆盖已有文件。`, confirmLabel: "上传" })) return;
    const sessionId = connection.sessionId;
    await request(async () => {
      if (id.current !== sessionId) throw new Error("SFTP 连接已断开");
      const bytes = await invoke<number>("operations_sftp_transfer", { sessionId, direction: "upload", localPath: localFile, remotePath: directory, name: uploadName });
      if (id.current !== sessionId || !mounted.current) return;
      setNotice(`上传完成 · ${bytes.toLocaleString()} 字节`); setLocalFile(""); setUploadName(""); await browse(sessionId, directory);
    });
  };
  const download = async (entry: Entry) => {
    if (!connection || busy) return;
    const sessionId = connection.sessionId;
    try {
      const localPath = await save({ defaultPath: entry.name }); if (!localPath) return;
      if (!await confirm({ title: "下载文件", message: `${target}\n远程：${connection.root}/${entry.path}\n本地：${localPath}\n不会覆盖已有文件。`, confirmLabel: "下载" })) return;
      await request(async () => {
        if (id.current !== sessionId) throw new Error("SFTP 连接已断开");
        const bytes = await invoke<number>("operations_sftp_transfer", { sessionId, direction: "download", localPath, remotePath: entry.path, name: null });
        if (mounted.current && id.current === sessionId) setNotice(`下载完成 · ${bytes.toLocaleString()} 字节 · ${localPath}`);
      });
    } catch (e) { setError(String(e)); }
  };
  return <div className="ops-overlay"><div ref={panel} tabIndex={-1} className="ops-sftp theme-dialog-surface" role="dialog" aria-modal="true" aria-label="SFTP 远程文件">
    <header><FolderSync size={21} /><strong>SFTP 远程文件</strong><Button variant="ghost" title="关闭文件工具" aria-label="关闭文件工具" disabled={busy && !connection} onClick={() => void close()}><X size={19} /></Button></header>
    <div className="ops-sftp-connect"><label>主机<Select aria-label="SFTP 主机" disabled={busy || !!connection || preview} value={profileId} onValueChange={setProfileId}><option value="">选择已保存主机</option>{catalog?.profiles.map((p) => <option key={p.id} value={p.id}>{p.name} · {HOST_ENVIRONMENTS[p.environment]} · {p.target.host}</option>)}</Select></label><Button title="重新加载主机" aria-label="重新加载 SFTP 主机" disabled={preview || busy || !!connection} onClick={() => void loadHosts()}><RefreshCw size={16} /></Button><label>远程根目录<Input aria-label="远程根目录" value={root} disabled={busy || !!connection} onChange={(e) => setRoot(e.target.value)} /></label><label>认证<Select aria-label="SFTP 认证方式" value={method} disabled={busy || !!connection} onValueChange={value => { setMethod(value); setSecret(""); }}><option value="agent">SSH Agent</option><option value="key">配置中的密钥</option><option value="password">密码</option></Select></label>{method !== "agent" && <label>{method === "key" ? "密钥口令（可空）" : "密码"}<Input type="password" autoComplete="off" value={secret} disabled={busy || !!connection} onChange={(e) => setSecret(e.target.value)} /></label>}<Button variant="primary" disabled={!profile || preview || busy || !!connection} onClick={() => void connect()}>连接</Button><Button disabled={!connection} onClick={() => void confirm({ title: busy ? "中止当前请求" : "断开文件连接", message: `${target}\n${busy ? "远端可能保留临时上传文件，请重连后检查。" : "不影响 SSH 终端。"}`, confirmLabel: "断开" }).then((yes) => { if (yes) return disconnect(); }).catch((e) => setError(String(e)))}><Unplug size={16} />断开</Button></div>
    {target && <p className="ops-sftp-target">{target}</p>}{connection && <p className="ops-sftp-target">{connection.root} · {connection.fingerprint}</p>}
    {error && <p className="ops-error" role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}{preview && <p role="status">设计预览不连接远程文件系统</p>}
    <div className="ops-sftp-path"><Button title="上级目录" aria-label="上级目录" disabled={!connection || !directory || busy} onClick={() => connection && void request(() => browse(connection.sessionId, directory.split('/').slice(0, -1).join('/')))}><ArrowUp size={17} /></Button><code>/{directory}</code><Button title="刷新目录" aria-label="刷新远程目录" disabled={!connection || busy} onClick={() => connection && void request(() => browse(connection.sessionId, directory))}><RefreshCw size={17} /></Button></div>
    <div className="ops-sftp-list">
      {listing?.entries.map((entry) => <div key={entry.path}>
        <Button variant="plain" disabled={busy || entry.kind !== "directory"} onClick={() => connection && void request(() => browse(connection.sessionId, entry.path))}>
          {entry.kind === "directory" ? folderIcon : fileIcon}<span>{entry.name}</span>
        </Button>
        <small>{entry.kind === "special" ? "链接 / 特殊文件" : entry.size == null ? "—" : `${entry.size.toLocaleString()} B`}</small>
        <Button title={`下载 ${entry.name}`} aria-label={`下载 ${entry.name}`} disabled={busy || entry.kind !== "file"} onClick={() => void download(entry)}><Download size={16} /></Button>
      </div>)}
      {!listing?.entries.length && <p>{busy ? "正在读取…" : !connection ? "尚未连接" : listing ? "目录为空" : "目录读取失败，可刷新重试"}</p>}
      {listing?.truncated && <p role="status">仅显示前 2000 项</p>}
    </div>
    <div className="ops-sftp-upload"><Button disabled={!connection || busy} onClick={() => void open({ multiple: false, directory: false }).then((file) => { if (typeof file === "string") { setLocalFile(file); setUploadName(file.split(/[\\/]/).pop() || ""); } }).catch((e) => setError(String(e)))}><File size={16} />选择文件</Button><span title={localFile}>{localFile || "未选择本地文件"}</span><Input aria-label="上传文件名" placeholder="远程文件名" value={uploadName} disabled={!localFile || busy} onChange={(e) => setUploadName(e.target.value)} /><Button disabled={!connection || !localFile || !uploadName || busy} onClick={() => void upload()}><Upload size={16} />上传</Button></div>
    {progress && <div className="ops-sftp-progress"><progress max={Math.max(1, progress.total)} value={progress.bytes} /><span>{progress.bytes.toLocaleString()} / {progress.total.toLocaleString()} B</span></div>}{dialog}
    {!!listing?.skipped && <p role="status">{listing.skipped} 项文件名格式不受支持，未显示</p>}
  </div></div>;
}
