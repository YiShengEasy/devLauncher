import { nativeMessage } from "@/nativeMessage";
import { t as tr } from "../i18n";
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
    try { await action(); } catch (e) { if (mounted.current) setError(nativeMessage(e)); }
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
    if (connection && !await confirm({ title: busy ? tr("中止传输并关闭", "Abort and close") : tr("断开 SFTP", "Disconnect SFTP"), message: `${target}\n${busy ? tr("当前请求会被中断，远端可能保留临时上传文件。", "Temporary uploads may remain on the server.") : tr("关闭此文件连接，不影响 SSH 终端和远端服务。", "SSH and remote services will stay active.")}`, confirmLabel: tr("断开并关闭", "Disconnect and close") })) return;
    try { await disconnect(); onClose(); } catch (e) { setError(nativeMessage(e)); }
  };
  useEffect(() => {
    mounted.current = true; panel.current?.focus();
    if (!preview) void loadHosts();
    let unlisten: (() => void) | undefined;
    if (!preview) void listen<{ sessionId: string; bytes: number; total: number }>("operations-sftp-progress", ({ payload }) => {
      if (payload.sessionId === id.current && mounted.current) setProgress(payload);
    }).then((fn) => { if (mounted.current) unlisten = fn; else fn(); }).catch((e) => mounted.current && setError(nativeMessage(e)));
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
      if (profile.environment === "production" && !await confirm({ title: tr("连接生产主机文件系统", "Connect to production files"), message: tr(`${target}\n远程根目录：${root}`, `${target}\nRemote root: ${root}`), confirmLabel: tr("连接", "Connect") })) return;
      const auth = { method, secret: secret || null }; setSecret("");
      const result = await invoke<Connected>("operations_sftp_connect", { profileId, revision: catalog.revision, root, auth });
      if (!mounted.current) { await invoke("operations_sftp_disconnect", { sessionId: result.sessionId }); return; }
      id.current = result.sessionId; setConnection(result);
      await browse(result.sessionId, "");
    });
  };
  const upload = async () => {
    if (!connection || !localFile || !uploadName || busy) return;
    if (!await confirm({ title: tr("上传文件", "Upload file"), message: `${target}\n本地：${localFile}\n远程：${connection.root}/${directory ? `${directory}/` : ""}${uploadName}\n不会覆盖已有文件。`, confirmLabel: tr("上传", "Upload") })) return;
    const sessionId = connection.sessionId;
    await request(async () => {
      if (id.current !== sessionId) throw new Error(tr("SFTP 连接已断开", "SFTP disconnected"));
      const bytes = await invoke<number>("operations_sftp_transfer", { sessionId, direction: "upload", localPath: localFile, remotePath: directory, name: uploadName });
      if (id.current !== sessionId || !mounted.current) return;
      setNotice(tr(`上传完成 · ${bytes.toLocaleString()} 字节`, `Uploaded · ${bytes.toLocaleString()} bytes`)); setLocalFile(""); setUploadName(""); await browse(sessionId, directory);
    });
  };
  const download = async (entry: Entry) => {
    if (!connection || busy) return;
    const sessionId = connection.sessionId;
    try {
      const localPath = await save({ defaultPath: entry.name }); if (!localPath) return;
      if (!await confirm({ title: tr("下载文件", "Download file"), message: tr(`${target}\n远程：${connection.root}/${entry.path}\n本地：${localPath}\n不会覆盖已有文件。`, `${target}\nRemote: ${connection.root}/${entry.path}\nLocal: ${localPath}\nExisting files will be preserved.`), confirmLabel: tr("下载", "Download") })) return;
      await request(async () => {
        if (id.current !== sessionId) throw new Error(tr("SFTP 连接已断开", "SFTP disconnected"));
        const bytes = await invoke<number>("operations_sftp_transfer", { sessionId, direction: "download", localPath, remotePath: entry.path, name: null });
        if (mounted.current && id.current === sessionId) setNotice(tr(`下载完成 · ${bytes.toLocaleString()} 字节 · ${localPath}`, `Downloaded · ${bytes.toLocaleString()} bytes · ${localPath}`));
      });
    } catch (e) { setError(nativeMessage(e)); }
  };
  return <div className="ops-overlay"><div ref={panel} tabIndex={-1} className="ops-sftp theme-dialog-surface" role="dialog" aria-modal="true" aria-label={tr("SFTP 远程文件", "SFTP files")}>
    <header><FolderSync size={21} /><strong>{tr("SFTP 远程文件", "SFTP files")}</strong><Button variant="ghost" title={tr("关闭文件工具", "Close files")} aria-label={tr("关闭文件工具", "Close files")} disabled={busy && !connection} onClick={() => void close()}><X size={19} /></Button></header>
    <div className="ops-sftp-connect"><label>{tr("主机", "Host")}<Select aria-label={tr("SFTP 主机", "SFTP host")} disabled={busy || !!connection || preview} value={profileId} onValueChange={setProfileId}><option value="">{tr("选择已保存主机", "Select saved host")}</option>{catalog?.profiles.map((p) => <option key={p.id} value={p.id}>{p.name} · {HOST_ENVIRONMENTS[p.environment]} · {p.target.host}</option>)}</Select></label><Button title={tr("重新加载主机", "Reload hosts")} aria-label={tr("重新加载 SFTP 主机", "Reload hosts")} disabled={preview || busy || !!connection} onClick={() => void loadHosts()}><RefreshCw size={16} /></Button><label>{tr("远程根目录", "Remote root")}<Input aria-label={tr("远程根目录", "Remote root")} value={root} disabled={busy || !!connection} onChange={(e) => setRoot(e.target.value)} /></label><label>{tr("认证", "Authentication")}<Select aria-label={tr("SFTP 认证方式", "SFTP authentication")} value={method} disabled={busy || !!connection} onValueChange={value => { setMethod(value); setSecret(""); }}><option value="agent">SSH Agent</option><option value="key">{tr("配置中的密钥", "Configured key")}</option><option value="password">{tr("密码", "Password")}</option></Select></label>{method !== "agent" && <label>{method === "key" ? tr("密钥口令（可空）", "Passphrase (optional)") : tr("密码", "Password")}<Input type="password" autoComplete="off" value={secret} disabled={busy || !!connection} onChange={(e) => setSecret(e.target.value)} /></label>}<Button variant="primary" disabled={!profile || preview || busy || !!connection} onClick={() => void connect()}>{tr("连接", "Connect")}</Button><Button disabled={!connection} onClick={() => void confirm({ title: busy ? tr("中止当前请求", "Abort request") : tr("断开文件连接", "Disconnect files"), message: `${target}\n${busy ? tr("远端可能保留临时上传文件，请重连后检查。", "Check for temporary uploads after reconnecting.") : tr("不影响 SSH 终端。", "SSH stays connected.")}`, confirmLabel: tr("断开", "Disconnect") }).then((yes) => { if (yes) return disconnect(); }).catch((e) => setError(nativeMessage(e)))}><Unplug size={16} />{tr("断开", "Disconnect")}</Button></div>
    {target && <p className="ops-sftp-target">{target}</p>}{connection && <p className="ops-sftp-target">{connection.root} · {connection.fingerprint}</p>}
    {error && <p className="ops-error" role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}{preview && <p role="status">{tr("设计预览不连接远程文件系统", "Preview has no remote connection")}</p>}
    <div className="ops-sftp-path"><Button title={tr("上级目录", "Parent folder")} aria-label={tr("上级目录", "Parent folder")} disabled={!connection || !directory || busy} onClick={() => connection && void request(() => browse(connection.sessionId, directory.split('/').slice(0, -1).join('/')))}><ArrowUp size={17} /></Button><code>/{directory}</code><Button title={tr("刷新目录", "Refresh folder")} aria-label={tr("刷新远程目录", "Refresh remote folder")} disabled={!connection || busy} onClick={() => connection && void request(() => browse(connection.sessionId, directory))}><RefreshCw size={17} /></Button></div>
    <div className="ops-sftp-list">
      {listing?.entries.map((entry) => <div key={entry.path}>
        <Button variant="plain" disabled={busy || entry.kind !== "directory"} onClick={() => connection && void request(() => browse(connection.sessionId, entry.path))}>
          {entry.kind === "directory" ? folderIcon : fileIcon}<span>{entry.name}</span>
        </Button>
        <small>{entry.kind === "special" ? tr("链接 / 特殊文件", "Link / special file") : entry.size == null ? "—" : `${entry.size.toLocaleString()} B`}</small>
        <Button title={tr(`下载 ${entry.name}`, `Download ${entry.name}`)} aria-label={tr(`下载 ${entry.name}`, `Download ${entry.name}`)} disabled={busy || entry.kind !== "file"} onClick={() => void download(entry)}><Download size={16} /></Button>
      </div>)}
      {!listing?.entries.length && <p>{busy ? tr("正在读取…", "Loading…") : !connection ? tr("尚未连接", "Disconnected") : listing ? tr("目录为空", "Empty folder") : tr("目录读取失败，可刷新重试", "Refresh to retry")}</p>}
      {listing?.truncated && <p role="status">{tr("仅显示前 2000 项", "First 2000 items")}</p>}
    </div>
    <div className="ops-sftp-upload"><Button disabled={!connection || busy} onClick={() => void open({ multiple: false, directory: false }).then((file) => { if (typeof file === "string") { setLocalFile(file); setUploadName(file.split(/[\\/]/).pop() || ""); } }).catch((e) => setError(nativeMessage(e)))}><File size={16} />{tr("选择文件", "Choose file")}</Button><span title={localFile}>{localFile || tr("未选择本地文件", "No file selected")}</span><Input aria-label={tr("上传文件名", "Upload name")} placeholder={tr("远程文件名", "Remote name")} value={uploadName} disabled={!localFile || busy} onChange={(e) => setUploadName(e.target.value)} /><Button disabled={!connection || !localFile || !uploadName || busy} onClick={() => void upload()}><Upload size={16} />{tr("上传", "Upload")}</Button></div>
    {progress && <div className="ops-sftp-progress"><progress max={Math.max(1, progress.total)} value={progress.bytes} /><span>{progress.bytes.toLocaleString()} / {progress.total.toLocaleString()} B</span></div>}{dialog}
    {!!listing?.skipped && <p role="status">{listing.skipped} {tr("项文件名格式不受支持，未显示", " unsupported names hidden")}</p>}
  </div></div>;
}
