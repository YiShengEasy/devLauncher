import { office } from "./office-route";
import { itemCount, t as tr } from "./locale";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Check, ChevronRight, CircleAlert, ClipboardPaste, FolderOpen, Image, MonitorUp, X } from "lucide-react";
import { issue, type Snapshot } from "./api";
import { fileType, size, uploadFile } from "./file-api";
import "./quick-upload.css";

const mib = 1024 * 1024;
const imageTypes = new Map(["png", "jpg", "jpeg", "webp", "heic", "heif"].map(ext => [fileType("." + ext), ext]));

async function clipboardScreenshot() {
  if (!navigator.clipboard?.read) throw Error(tr("浏览器不支持粘贴图片，请从相册选图", "Pasting unavailable. Choose from photos."));
  try {
    for (const item of await navigator.clipboard.read()) {
      const type = item.types.find(t => imageTypes.has(t));
      if (type) return new File([await item.getType(type)], tr("手机截图.", "Screenshot.") + imageTypes.get(type), { type });
    }
  } catch {
    throw Error(tr("无法读取剪贴板，请允许粘贴或从相册选图", "Allow paste or choose from photos."));
  }
  throw Error(tr("剪贴板里没有可用的图片，请先复制截图或从相册选图", "Copy a screenshot or choose from photos."));
}

type Source = "clipboard" | "album" | "files";
const options = {
  clipboard: { label: tr("粘贴截图", "Paste image"), Icon: ClipboardPaste, destination: tr("暂存区", "Staging") },
  album: { label: tr("从相册选图", "Photos"), Icon: Image, destination: tr("暂存区", "Staging") },
  files: { label: tr("选择文件", "Files"), Icon: FolderOpen, destination: tr("收件夹", "Inbox") },
};
type Job = {
  source: Source;
  name: string;
  bytes: number;
  index: number;
  count: number;
  percent: number;
  status: "busy" | "success" | "failed";
  error?: string;
  received?: string[];
};

const uploadLabel = office ? tr("传到电脑", "Send to computer") : tr("传到 Mac", "Send to Mac");
export const UploadRevision = createContext(0);
const UploadControl = createContext<{ job?: Job; open: () => void } | null>(null);

export const useUploadBusy = () => useContext(UploadControl)?.job?.status === "busy";

export function UploadButton() {
  const control = useContext(UploadControl);
  if (!control) return null;
  const { job, open } = control;
  return <button type="button" className="upload-trigger" onClick={open}
    aria-label={uploadLabel} aria-haspopup="dialog" title={uploadLabel}>
    {job?.status === "busy" ?
      <span className="upload-ring" style={{ background: `conic-gradient(var(--info) ${job.percent}%, var(--rail) 0)` }}>
        <b>{job.percent}</b>
      </span> :
      <span className={job?.status}>
        {!job ? <MonitorUp size={21} /> : job.status === "success" ? <Check size={21} /> : <CircleAlert size={21} />}
      </span>}
  </button>;
}

// Keep the transfer above both the tab switch and the separate conversation view.
// A file grant change invalidates the upload without unmounting a conversation.
export function QuickUpload({ state, offline, children }: { state: Snapshot; offline: boolean; children: ReactNode }) {
  const grant = !state.guest && !state.readOnly && state.files?.upload ? state.files : undefined;
  const [revision, setRevision] = useState(0);
  const [job, setJob] = useState<Job>();
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState(false);
  const active = useRef<AbortController>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const album = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const dragStart = useRef<number>(0);
  const busy = job?.status === "busy";
  const failed = job?.status === "failed";
  const { Icon, destination } = options[job?.source ?? "files"];
  const title = !job ? uploadLabel : failed ? tr("上传失败", "Upload failed") : busy ? (office ? tr("正在传到电脑", "Sending to computer") : tr("正在传到 Mac", "Sending to Mac")) : tr("已存入", "Saved to ") + destination;

  useLayoutEffect(() => {
    setOpen(false);
    setJob(undefined);
    setNotice(false);
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [state.identity, grant?.version, grant?.library]);

  useLayoutEffect(() => {
    if (!open) return;
    const panel = dialog.current;
    panel?.showModal();
    return () => panel?.close();
  }, [open]);

  useEffect(() => {
    if (open || !job || job.status === "busy") return;
    setNotice(true);
    const timer = window.setTimeout(() => {
      setNotice(false);
      if (job.status === "success") setJob(undefined);
    }, 4200);
    return () => window.clearTimeout(timer);
  }, [open, job]);

  function show() {
    setNotice(false);
    setOpen(true);
  }
  function close() {
    if (!busy) setJob(undefined);
    setOpen(false);
  }
  function cancel() {
    active.current?.abort();
    active.current = null;
    setJob(undefined);
  }

  async function upload(source: Source, files: File[] = []) {
    const temporary = source !== "files";
    if (!grant || (temporary && !grant.library) || active.current || (source !== "clipboard" && !files.length)) return;
    const controller = active.current = new AbortController();
    const { signal } = controller;
    const received: string[] = [];
    let batch: Job = { source, name: tr("正在读取剪贴板…", "Reading clipboard…"), index: 0, bytes: 0, count: 1, percent: 0, status: "busy" };
    try {
      if (source === "clipboard") {
        setJob(batch);
        files = [await clipboardScreenshot()];
        signal.throwIfAborted();
      }
      const total = files.reduce((sum, file) => sum + file.size, 0);
      batch = { ...batch, name: files[0].name, bytes: total, count: files.length };
      if (files.some(file => file.size > 256 * mib)) throw Error(tr("单个文件最多上传 256 MB", "256 MB per file maximum"));
      if (temporary && files.some(file => !imageTypes.has(fileType(file.name)))) {
        throw Error(tr("请选择 PNG、JPEG、WebP、HEIC 或 HEIF 图片", "Choose PNG, JPEG, WebP, HEIC or HEIF"));
      }
      let sent = 0;
      for (const file of files) {
        signal.throwIfAborted();
        batch = { ...batch, name: file.name, index: received.length + 1 };
        setJob(batch);
        const name = await uploadFile(state.identity, file, signal, percent => {
          if (signal.aborted) return;
          const overall = total ? (sent * 100 + file.size * percent) / total : (received.length * 100 + percent) / files.length;
          batch = { ...batch, percent: Math.min(99, Math.round(overall)) };
          setJob(batch);
        }, temporary);
        received.push(name);
        sent += file.size;
      }
      if (!signal.aborted) setJob({ ...batch, name: received[0], percent: 100, status: "success", received });
    } catch (error) {
      if (!signal.aborted) setJob({ ...batch, status: "failed", received,
        error: (received.length ? tr(`已上传 ${itemCount(received.length)}，`, `${itemCount(received.length)} uploaded. `) : "") + issue(error) });
    } finally {
      if (active.current === controller) active.current = null;
      // Cancelling later chunks does not undo already accepted files.
      if (received.length) setRevision(n => n + 1);
    }
  }

  return <UploadControl.Provider value={grant ? { job, open: show } : null}>
    <UploadRevision.Provider value={revision}>{children}</UploadRevision.Provider>
    {grant && open && <dialog className="upload-sheet" ref={dialog} aria-label={tr("快捷上传", "Quick upload")}
      onCancel={e => { e.preventDefault(); close(); }}
      onClick={e => { if (e.target === e.currentTarget) close(); }}>
      <div className="upload-body">
        <div className="upload-heading"
          onTouchStart={e => { dragStart.current = e.touches[0].clientY; }}
          onTouchEnd={e => { if (e.changedTouches[0].clientY - dragStart.current > 55) close(); }}>
          <div className="rowbody">
            <h2 aria-live="polite">{title}</h2>
            <div className="upload-target" data-offline={offline}><i /><span className="truncate">{state.host}</span>{offline && tr(" · 正在重连", " · Reconnecting")}</div>
          </div>
          {!busy && <button type="button" className="upload-close" aria-label={tr("关闭", "Close")} onClick={close}><X size={18} /></button>}
        </div>
        {!job ? <div className="upload-choices">
          {grant.library && <input type="file" ref={album} hidden multiple accept={[...imageTypes.keys()].join(",")}
            onChange={e => { void upload("album", Array.from(e.target.files ?? [])); e.target.value = ""; }} />}
          <input type="file" ref={picker} hidden multiple
            onChange={e => { void upload("files", Array.from(e.target.files ?? [])); e.target.value = ""; }} />
          {(Object.keys(options) as Source[]).map(source => {
            if (source !== "files" && !grant.library) return null;
            const { label, destination, Icon } = options[source];
            return <button key={source} type="button" className="upload-choice" data-source={source} aria-label={label}
              onClick={() => source === "clipboard" ? void upload(source) : (source === "album" ? album : picker).current?.click()}>
              <span className="upload-symbol"><Icon size={21} /></span>
              <strong>{label}</strong><span>{destination}</span><ChevronRight size={16} />
            </button>;
          })}
        </div> : <>
          {failed ? <p className="upload-error" role="alert">{job.error}</p> :
            <div className="upload-current">
              <span className="upload-symbol"><Icon size={21} /></span>
              <div className="rowbody">
                <strong className={busy ? "truncate" : "upload-name"}>{!busy && job.count > 1 ? job.count + tr(" 个文件", " files") : job.name}</strong>
                <small>{busy && job.count > 1 && `${job.index}/${job.count} · `}{size(job.bytes)} · {destination}</small>
              </div>
              {busy ? <b>{job.percent}%</b> : <Check size={23} color="var(--success)" />}
            </div>}
          {job.count > 1 && !!job.received?.length && <ul className="upload-results" aria-label={tr("已上传文件", "Uploaded files")}>
            {job.received.map((name, i) => <li key={i}><Check size={15} color="var(--success)" />{name}</li>)}
          </ul>}
          {busy && <progress aria-label={tr("上传进度", "Progress")} value={job.percent} max={100} />}
          <div className="upload-actions">
            {failed ? <button type="button" onClick={() => setJob(undefined)}>{tr("返回", "Back")}</button> : <>
              <button type="button" onClick={cancel}>{busy ? tr("取消上传", "Cancel") : tr("继续上传", "Upload more")}</button>
              <button type="button" onClick={close}>{busy ? tr("收起", "Hide") : tr("完成", "Done")}</button>
            </>}
          </div>
        </>}
        <p className="upload-note">{busy ? tr("收起后可在其他页面查看进度", "Track progress on other pages") : tr("仅传到电脑，不会发送到会话", "Sent to the computer only, outside chat")}</p>
      </div>
    </dialog>}
    {grant && !open && notice && job && <button type="button" className="upload-toast" onClick={show}>
      {failed ? <CircleAlert size={17} /> : <Check size={17} />}<span role="status">{title}</span><b>{tr("查看", "View")}</b>
    </button>}
  </UploadControl.Provider>;
}
