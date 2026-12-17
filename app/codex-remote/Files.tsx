import { useEffect, useRef, useState } from "react";
import { Alert, Button, Drawer, Dropdown, Input, Progress, Segmented, message } from "antd";
import {
  Archive, CheckCircle2, ChevronRight, Circle, CodeXml, Download, File, FileText, Film, Folder,
  Image as Picture, ListFilter, Music, Search, Sheet, Upload,
} from "lucide-react";
import { issue } from "./api";
import { Empty, Notice, relativeTime } from "./common";
import { downloadFiles, fileType, listFiles, readFileBlob, uploadFile, type FileItem } from "./file-api";
import { PdfPreview } from "./PdfPreview";
import "./files.css";

const mib = 1024 * 1024;
const labels = { recent: "最近", favorite: "收藏", temporary: "暂存", archive: "归档", folders: "目录" };
type View = keyof typeof labels;
const icons = {
  文档: FileText, 表格: Sheet, 图片: Picture, 视频: Film, 音频: Music, 压缩包: Archive, 代码: CodeXml, 其他: File,
};
type Props = {
  identity: string;
  grant: { library: boolean; upload: boolean; folders: boolean };
  refreshEpoch: number;
};

function size(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  const unit = bytes < mib ? 1024 : mib;
  return Number((bytes / unit).toFixed(1)) + (unit === mib ? " MB" : " KB");
}

function Media({ blob, name }: { blob: Blob; name: string }) {
  const [src, setSrc] = useState("");
  const [text, setText] = useState("");
  const [failed, setFailed] = useState(false);
  const isText = blob.type.startsWith("text/");
  useEffect(() => {
    if (isText) {
      let live = true;
      void blob.slice(0, mib).text().then(value => { if (live) setText(value); })
        .catch(() => { if (live) setFailed(true); });
      return () => { live = false; };
    }
    if (blob.type === "application/pdf") return;
    const url = URL.createObjectURL(blob);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [blob, isText]);
  if (failed) return <Notice text="浏览器无法显示此格式，请下载原文件查看。" />;
  if (isText) return <>
    {blob.size > mib && <Alert type="info" title="仅显示前 1 MB，下载后可查看全文。" />}
    <pre>{text}</pre>
  </>;
  if (blob.type === "application/pdf") return <PdfPreview blob={blob} />;
  if (!src) return null;
  const media = { src, onError: () => setFailed(true) };
  if (blob.type.startsWith("image/")) return <img {...media} alt={name} />;
  if (blob.type.startsWith("video/")) return <video {...media} controls playsInline />;
  if (blob.type.startsWith("audio/")) return <audio {...media} controls />;
  return <Empty>此格式请下载后查看</Empty>;
}

function Transfer({ label, percent, cancel }: { label: string; percent: number; cancel: () => void }) {
  return <div className="files-transfer" role="status">
    <div className="spread">
      <strong className="truncate">{label}</strong>
      <Button type="text" onClick={cancel}>取消</Button>
    </div>
    <Progress percent={Math.round(percent)} />
  </div>;
}

function Preview({ identity, item, close, download }: {
  identity: string; item: FileItem; close: () => void; download: () => void;
}) {
  const [blob, setBlob] = useState<Blob>();
  const [error, setError] = useState("");
  const [percent, setPercent] = useState(0);
  const [retry, setRetry] = useState(0);
  const hint = !item.size ? "文件为空" : item.size > 512 * mib ? "文件超过 512 MB，请在 Mac 上查看" :
    item.size > 64 * mib ? "超过 64 MB，请下载后查看" :
    fileType(item.name) === "application/octet-stream" ? "此格式请下载后查看" : "";
  useEffect(() => {
    if (hint) return;
    const controller = new AbortController();
    const { signal } = controller;
    setPercent(0);
    setError("");
    void readFileBlob(identity, item, signal, setPercent)
      .then(data => { if (!signal.aborted) setBlob(data); })
      .catch(e => { if (!signal.aborted) setError(issue(e)); });
    return () => controller.abort();
  }, [identity, item, hint, retry]);
  return <Drawer open placement="bottom" size="92dvh" rootClassName="files-preview" onClose={close}
    title={<div className="files-name">{item.name}</div>}
    footer={<div className="spread">
      <small className="truncate">{item.kind} · {size(item.size)}</small>
      <Button type="primary" icon={<Download size={17} />} disabled={item.size > 512 * mib} onClick={download}>下载原件</Button>
    </div>}>
    {hint ? <Empty>{hint}</Empty> : error ? <>
      <Notice text={error} /><Button onClick={() => setRetry(n => n + 1)}>重新加载</Button>
    </> : blob ? <Media blob={blob} name={item.name} /> :
      <Transfer label="正在加载预览" percent={percent} cancel={close} />}
  </Drawer>;
}

function FileSymbol({ item }: { item: FileItem }) {
  const Icon = item.folder ? Folder : icons[item.kind as keyof typeof icons] ?? File;
  return <span className="symbol" data-kind={item.folder ? "目录" : item.kind}><Icon size={21} /></span>;
}

export function Files({ identity, grant, refreshEpoch }: Props) {
  const [toast, context] = message.useMessage();
  const [view, setView] = useState<View>(grant.library ? "recent" : "folders");
  const [trail, setTrail] = useState<FileItem[]>([]);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState("");
  const [items, setItems] = useState<FileItem[]>([]);
  const [next, setNext] = useState<number>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [selected, setSelected] = useState<FileItem[] | null>(null);
  const [preview, setPreview] = useState<FileItem>();
  const [job, setJob] = useState<{ label: string; percent: number }>();
  const [failure, setFailure] = useState("");
  const listing = useRef<AbortController>(null);
  const transfer = useRef<AbortController>(null);
  const picker = useRef<HTMLInputElement>(null);
  const folder = trail.at(-1)?.ref;
  const placeholder = view === "folders"
    ? (!folder && grant.upload ? "搜索目录和收件夹文件" : "搜索当前目录")
    : (view === "recent" && grant.upload ? "搜索文件、项目和收件夹" : "搜索文件名、项目");
  const views = (Object.keys(labels) as View[]).filter(k => k === "folders" ? grant.folders || grant.upload : grant.library);

  async function load(offset?: number) {
    listing.current?.abort();
    const controller = listing.current = new AbortController();
    setLoading(true);
    setError("");
    try {
      const data = await listFiles(identity, { view, folder, query: query.trim(), kind, offset }, controller.signal);
      if (controller.signal.aborted) return;
      setItems(old => {
        if (!offset) return data.items;
        const known = new Set(old.map(item => item.ref));
        return old.concat(data.items.filter(item => !known.has(item.ref)));
      });
      setNext(data.next);
    } catch (e) {
      if (!controller.signal.aborted) setError(issue(e));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  useEffect(() => {
    setItems([]);
    setNext(undefined);
    setSelected(null);
    setLoading(true);
    setError("");
    const timer = window.setTimeout(() => void load(), query ? 240 : 0);
    return () => { window.clearTimeout(timer); listing.current?.abort(); };
  }, [identity, view, folder, query, kind, refreshEpoch, refresh]);
  useEffect(() => () => transfer.current?.abort(), []);

  function browse(target: View, path: FileItem[] = []) {
    setView(target);
    setTrail(path);
    setKind("");
    setQuery("");
  }

  function toggle(item: FileItem) {
    if (!selected) return;
    if (selected.some(f => f.ref === item.ref)) {
      setSelected(selected.filter(f => f.ref !== item.ref));
      return;
    }
    const group = [...selected, item];
    if (group.length > 100) return void toast.warning("最多选择 100 个文件");
    if (group.length > 1 && group.reduce((sum, f) => sum + f.size, 0) > 256 * mib) {
      return void toast.warning("打包上限为 256 MB，请分批下载");
    }
    setSelected(group);
  }

  async function run(work: (signal: AbortSignal, update: (label: string, percent: number) => void) => Promise<void>) {
    if (transfer.current) return;
    const controller = transfer.current = new AbortController();
    const { signal } = controller;
    setFailure("");
    try {
      await work(signal, (label, percent) => { if (!signal.aborted) setJob({ label, percent }); });
    } catch (e) {
      if (!signal.aborted) setFailure(issue(e));
    } finally {
      transfer.current = null;
      setJob(undefined);
    }
  }

  function download(files: FileItem[]) {
    setPreview(undefined);
    void run(async (signal, update) => {
      const label = files.length > 1 ? "打包下载 " + files.length + " 个文件" : "下载 " + files[0].name;
      update(label, 0);
      await downloadFiles(identity, files, signal, n => update(label, n));
      if (!signal.aborted) {
        setSelected(null);
        void toast.success("已交给浏览器下载");
      }
    });
  }

  function upload(files: File[]) {
    if (!files.length || !grant.upload) return;
    if (files.some(f => f.size > 256 * mib)) return void toast.warning("上传单个文件不能超过 256 MB");
    void run(async (signal, update) => {
      let count = 0;
      try {
        for (const file of files) {
          if (signal.aborted) return;
          const label = "上传至收件夹 " + (count + 1) + "/" + files.length + " · " + file.name;
          update(label, 0);
          await uploadFile(identity, file, signal, n => update(label, n));
          count++;
        }
        if (!signal.aborted) void toast.success(count + " 个文件已上传至 Mac 收件夹");
      } finally {
        if (count) setRefresh(n => n + 1);
      }
    });
  }

  return <section className="file-library" aria-label="文件库">
    {context}
    {views.length > 1 && <Segmented<View> block value={view} onChange={key => browse(key)}
      options={views.map(key => ({ value: key, label: labels[key] }))} />}
    <div className="files-filter">
      <Input type="search" allowClear prefix={<Search size={17} />} placeholder={placeholder}
        value={query} maxLength={128} onChange={e => setQuery(e.target.value)} />
      <Dropdown trigger={["click"]} menu={{
        selectable: true, selectedKeys: [kind || "全部"], onClick: ({ key }) => setKind(key === "全部" ? "" : key),
        items: ["全部", ...Object.keys(icons)].map(key => ({ key, label: key })),
      }}>
        <Button aria-label={"文件类型 " + (kind || "全部")} icon={<ListFilter size={17} />}>{kind || "类型"}</Button>
      </Dropdown>
    </div>
    {view === "folders" && <div className="files-trail" aria-label="目录路径">
      <Button type="text" onClick={() => browse("folders")}>全部目录</Button>
      {trail.map((item, i) => <div key={item.ref}>
        <ChevronRight size={14} />
        <Button type="text" onClick={() => browse("folders", trail.slice(0, i + 1))}>
          <span className="truncate">{item.name}</span>
        </Button>
      </div>)}
    </div>}
    <div className="spread files-toolbar">
      <small>{selected ? "已选 " + selected.length + " 项" : items.length + (next ? "+" : "") + " 项"}</small>
      {grant.upload && !selected && <>
        <input ref={picker} type="file" hidden multiple onChange={e => {
          upload(Array.from(e.target.files ?? []));
          e.target.value = "";
        }} />
        <Button type="link" icon={<Upload size={17} />} onClick={() => picker.current?.click()}>上传到 Mac</Button>
      </>}
      <Button type="text" disabled={!selected && !items.some(i => !i.folder && i.size <= 512 * mib)}
        onClick={() => setSelected(selected ? null : [])}>{selected ? "取消多选" : "多选"}</Button>
    </div>
    <div className="group">
      {items.map(item => {
        const checked = selected?.some(f => f.ref === item.ref);
        const tooLarge = item.size > 512 * mib;
        return <div className="line" key={item.ref}>
          <button type="button" className="files-item"
            disabled={!!selected && (!!item.folder || tooLarge)} aria-pressed={selected ? checked : undefined}
            onClick={() => item.folder ? browse("folders", [...trail, item]) : selected ? toggle(item) : setPreview(item)}>
            {selected && !item.folder && (checked ? <CheckCircle2 color="var(--accent)" size={20} /> : <Circle size={20} />)}
            <FileSymbol item={item} />
            <span className="rowbody">
              <strong className="truncate">{item.name}</strong>
              {!item.folder && <span className="meta">
                <span>{size(item.size)}</span>
                {!!item.modified && <time>{relativeTime(item.modified)}</time>}
                {item.inbox && <span>收件夹</span>}
                {item.project && <span className="truncate">{item.project}</span>}
              </span>}
            </span>
            {item.folder && <ChevronRight size={17} />}
          </button>
          {!selected && !item.folder && <Button type="text" className="icon" icon={<Download size={19} />}
            aria-label={"下载 " + item.name} disabled={tooLarge} onClick={() => download([item])} />}
        </div>;
      })}
    </div>
    {error ? <Alert type="error" title={error} action={<Button onClick={() => void load(next)}>重试</Button>} /> :
      next ? <Button block loading={loading} onClick={() => void load(next)}>加载更多</Button> :
      loading ? <Empty>正在读取文件…</Empty> :
      !items.length && <Empty>{query || kind ? "没有匹配的文件" : view === "folders" ? "此目录为空" : "暂无文件"}</Empty>}
    {selected && <div className="spread files-selection">
      <small>{selected.length} 项 · {size(selected.reduce((sum, f) => sum + f.size, 0))}</small>
      <Button type="primary" icon={<Download size={17} />} disabled={!selected.length} onClick={() => download(selected)}>
        {selected.length > 1 ? "打包下载" : "下载"}</Button>
    </div>}
    {preview && <Preview identity={identity} item={preview} close={() => setPreview(undefined)} download={() => download([preview])} />}
    {(job || failure) && <Drawer open placement="bottom" size="auto" title={failure ? "传输失败" : "文件传输"}
      onClose={() => { transfer.current?.abort(); setFailure(""); }}>
      {failure ? <Notice text={failure} /> : job &&
        <Transfer label={job.label} percent={job.percent} cancel={() => transfer.current?.abort()} />}
    </Drawer>}
  </section>;
}
