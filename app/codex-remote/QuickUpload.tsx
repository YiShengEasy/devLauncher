import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Check, ChevronRight, CircleAlert, ClipboardPaste, FolderOpen, Image, MonitorUp, X } from "lucide-react";
import { issue, type Snapshot } from "./api";
import { fileType, size, uploadFile } from "./file-api";
import "./quick-upload.css";

const mib = 1024 * 1024;
const imageTypes = new Map(["png", "jpg", "jpeg", "webp", "heic", "heif"].map(ext => [fileType("." + ext), ext]));

async function clipboardScreenshot() {
  if (!navigator.clipboard?.read) throw Error("浏览器不支持粘贴图片，请从相册选图");
  try {
    for (const item of await navigator.clipboard.read()) {
      const type = item.types.find(t => imageTypes.has(t));
      if (type) return new File([await item.getType(type)], "手机截图." + imageTypes.get(type), { type });
    }
  } catch {
    throw Error("无法读取剪贴板，请允许粘贴或从相册选图");
  }
  throw Error("剪贴板里没有可用的图片，请先复制截图或从相册选图");
}

type Source = "clipboard" | "album" | "files";
const options = {
  clipboard: { label: "粘贴截图", Icon: ClipboardPaste, destination: "暂存区" },
  album: { label: "从相册选图", Icon: Image, destination: "暂存区" },
  files: { label: "选择文件", Icon: FolderOpen, destination: "收件夹" },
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

export const UploadRevision = createContext(0);
const UploadControl = createContext<{ job?: Job; open: () => void } | null>(null);

export function UploadButton() {
  const control = useContext(UploadControl);
  if (!control) return null;
  const { job, open } = control;
  return <button type="button" className="upload-trigger" onClick={open}
    aria-label="传到 Mac" aria-haspopup="dialog" title="传到 Mac">
    {job?.status === "busy" ?
      <span className="upload-ring" style={{ background: `conic-gradient(var(--accent) ${job.percent}%, #dde9ff 0)` }}>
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
  const title = !job ? "传到 Mac" : failed ? "上传失败" : busy ? "正在传到 Mac" : "已存入" + destination;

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
    let batch: Job = { source, name: "正在读取剪贴板…", index: 0, bytes: 0, count: 1, percent: 0, status: "busy" };
    try {
      if (source === "clipboard") {
        setJob(batch);
        files = [await clipboardScreenshot()];
        signal.throwIfAborted();
      }
      const total = files.reduce((sum, file) => sum + file.size, 0);
      batch = { ...batch, name: files[0].name, bytes: total, count: files.length };
      if (files.some(file => file.size > 256 * mib)) throw Error("单个文件最多上传 256 MB");
      if (temporary && files.some(file => !imageTypes.has(fileType(file.name)))) {
        throw Error("请选择 PNG、JPEG、WebP、HEIC 或 HEIF 图片");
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
        error: (received.length ? "已上传 " + received.length + " 项，" : "") + issue(error) });
    } finally {
      if (active.current === controller) active.current = null;
      // Cancelling later chunks does not undo already accepted files.
      if (received.length) setRevision(n => n + 1);
    }
  }

  return <UploadControl.Provider value={grant ? { job, open: show } : null}>
    <UploadRevision.Provider value={revision}>{children}</UploadRevision.Provider>
    {grant && open && <dialog className="upload-sheet" ref={dialog} aria-label="快捷上传"
      onCancel={e => { e.preventDefault(); close(); }}
      onClick={e => { if (e.target === e.currentTarget) close(); }}>
      <div className="upload-body">
        <div className="upload-heading"
          onTouchStart={e => { dragStart.current = e.touches[0].clientY; }}
          onTouchEnd={e => { if (e.changedTouches[0].clientY - dragStart.current > 55) close(); }}>
          <div className="rowbody">
            <h2 aria-live="polite">{title}</h2>
            <div className="upload-target" data-offline={offline}><i /><span className="truncate">{state.host}</span>{offline && " · 正在重连"}</div>
          </div>
          {!busy && <button type="button" className="upload-close" aria-label="关闭" onClick={close}><X size={18} /></button>}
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
                <strong className={busy ? "truncate" : "upload-name"}>{!busy && job.count > 1 ? job.count + " 个文件" : job.name}</strong>
                <small>{busy && job.count > 1 && `${job.index}/${job.count} · `}{size(job.bytes)} · {destination}</small>
              </div>
              {busy ? <b>{job.percent}%</b> : <Check size={23} color="#13825e" />}
            </div>}
          {job.count > 1 && !!job.received?.length && <ul className="upload-results" aria-label="已上传文件">
            {job.received.map((name, i) => <li key={i}><Check size={15} color="#13825e" />{name}</li>)}
          </ul>}
          {busy && <progress aria-label="上传进度" value={job.percent} max={100} />}
          <div className="upload-actions">
            {failed ? <button type="button" onClick={() => setJob(undefined)}>返回</button> : <>
              <button type="button" onClick={cancel}>{busy ? "取消上传" : "继续上传"}</button>
              <button type="button" onClick={close}>{busy ? "收起" : "完成"}</button>
            </>}
          </div>
        </>}
        <p className="upload-note">{busy ? "收起后可在其他页面查看进度" : "仅传到电脑，不会发送到会话"}</p>
      </div>
    </dialog>}
    {grant && !open && notice && job && <button type="button" className="upload-toast" onClick={show}>
      {failed ? <CircleAlert size={17} /> : <Check size={17} />}<span role="status">{title}</span><b>查看</b>
    </button>}
  </UploadControl.Provider>;
}
