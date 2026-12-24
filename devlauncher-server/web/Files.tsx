import { itemCount, t as tr } from "./locale";
import { useContext, useEffect, useRef, useState } from "react";
import { Alert, Button, Drawer, Dropdown, Input, Progress, Segmented, message } from "antd";
import {
  Archive, CheckCircle2, ChevronRight, Circle, CodeXml, Download, File as FileIcon, FileText, Film, Folder,
  Image as Picture, ListFilter, Music, Search, Sheet,
} from "lucide-react";
import { issue } from "./api";
import { Empty, Notice, relativeTime } from "./common";
import { downloadFiles, fileType, listFiles, readFileBlob, size, type FileItem } from "./file-api";
import { PdfPreview } from "./PdfPreview";
import { UploadRevision } from "./QuickUpload";
import "./files.css";

const mib = 1024 * 1024;
const fileTypes: Record<string, string> = {
  文档: "Documents", 表格: "Sheets", 图片: "Images", 视频: "Video",
  音频: "Audio", 压缩包: "Archives", 代码: "Code", 其他: "Other", 目录: "Folder",
};
const kindLabel = (kind: string) => tr(kind, fileTypes[kind] ?? kind);
const labels = { recent: tr("最近", "Recent"), favorite: tr("收藏", "Starred"), temporary: tr("暂存", "Staged"), archive: tr("归档", "Archive"), folders: tr("目录", "Folders") };
type View = keyof typeof labels;
const icons = {
  文档: FileText, 表格: Sheet, 图片: Picture, 视频: Film, 音频: Music, 压缩包: Archive, 代码: CodeXml, 其他: FileIcon,
};
type Props = {
  identity: string;
  grant: { library: boolean; upload: boolean; folders: boolean };
  refreshEpoch: number;
};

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
  if (failed) return <Notice text={tr("浏览器无法显示此格式，请下载原文件查看。", "Download the original to view this format.")} />;
  if (isText) return <>
    {blob.size > mib && <Alert type="info" title={tr("仅显示前 1 MB，下载后可查看全文。", "First 1 MB only. Download to read more.")} />}
    <pre>{text}</pre>
  </>;
  if (blob.type === "application/pdf") return <PdfPreview blob={blob} />;
  if (!src) return null;
  const media = { src, onError: () => setFailed(true) };
  if (blob.type.startsWith("image/")) return <img {...media} alt={name} />;
  if (blob.type.startsWith("video/")) return <video {...media} controls playsInline />;
  if (blob.type.startsWith("audio/")) return <audio {...media} controls />;
  return <Empty>{tr("此格式请下载后查看", "Download to view")}</Empty>;
}

function Transfer({ label, percent, cancel }: { label: string; percent: number; cancel: () => void }) {
  return <div className="files-transfer" role="status">
    <div className="spread">
      <strong className="truncate">{label}</strong>
      <Button type="text" onClick={cancel}>{tr("取消", "Cancel")}</Button>
    </div>
    <Progress percent={Math.round(percent)} strokeColor={percent >= 100 ? "var(--success)" : "var(--info)"} railColor="var(--rail)" />
  </div>;
}

function Preview({ identity, item, close, download }: {
  identity: string; item: FileItem; close: () => void; download: () => void;
}) {
  const [blob, setBlob] = useState<Blob>();
  const [error, setError] = useState("");
  const [percent, setPercent] = useState(0);
  const [retry, setRetry] = useState(0);
  const hint = !item.size ? tr("文件为空", "Empty file") : item.size > 512 * mib ? tr("文件超过 512 MB，请在目标电脑查看", "Over 512 MB. Open on the target computer.") :
    item.size > 64 * mib ? tr("超过 64 MB，请下载后查看", "Over 64 MB. Download to view.") :
    fileType(item.name) === "application/octet-stream" ? tr("此格式请下载后查看", "Download to view") : "";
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
      <small className="truncate">{kindLabel(item.kind)} · {size(item.size)}</small>
      <Button type="primary" icon={<Download size={17} />} disabled={item.size > 512 * mib} onClick={download}>{tr("下载原件", "Download original")}</Button>
    </div>}>
    {hint ? <Empty>{hint}</Empty> : error ? <>
      <Notice text={error} /><Button onClick={() => setRetry(n => n + 1)}>{tr("重新加载", "Reload")}</Button>
    </> : blob ? <Media blob={blob} name={item.name} /> :
      <Transfer label={tr("正在加载预览", "Loading preview")} percent={percent} cancel={close} />}
  </Drawer>;
}

function FileSymbol({ item }: { item: FileItem }) {
  const Icon = item.folder ? Folder : icons[item.kind as keyof typeof icons] ?? FileIcon;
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
  const refresh = useContext(UploadRevision);
  const [selected, setSelected] = useState<FileItem[] | null>(null);
  const [preview, setPreview] = useState<FileItem>();
  const [job, setJob] = useState<{ label: string; percent: number }>();
  const [failure, setFailure] = useState("");
  const listing = useRef<AbortController>(null);
  const transfer = useRef<AbortController>(null);
  const folder = trail.at(-1)?.ref;
  const placeholder = view === "folders"
    ? (!folder && grant.upload ? tr("搜索目录和收件夹文件", "Search folders and inbox") : tr("搜索当前目录", "Search this folder"))
    : (view === "recent" && grant.upload ? tr("搜索文件、项目和收件夹", "Search files, projects and inbox") : tr("搜索文件名、项目", "Search files and projects"));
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

  // FileHub imports and uploads by other clients do not change our grant or
  // local upload revision. Recheck the open list without resetting the UI.
  useEffect(() => {
    if (loading || selected || preview || job || error) return;
    let polling: AbortController | undefined;
    async function check() {
      if (document.hidden || !navigator.onLine || polling || transfer.current) return;
      const controller = polling = new AbortController();
      const filters = { view, folder, query: query.trim(), kind };
      try {
        let page = await listFiles(identity, filters, controller.signal);
        if (controller.signal.aborted) return;
        const rows = page.items;
        // Re-read additional pages only if the leading page has shifted.
        if (JSON.stringify(rows) === JSON.stringify(items.slice(0, rows.length)) &&
            (rows.length === items.length ? page.next === next : page.next === rows.length)) return;
        const seen = new Set(rows.map(row => row.ref));
        while (page.next && page.next < items.length) {
          const offset = page.next;
          page = await listFiles(identity, { ...filters, offset }, controller.signal);
          if (controller.signal.aborted || (page.next && page.next <= offset)) return;
          for (const row of page.items) {
            if (!seen.has(row.ref)) rows.push(row);
            seen.add(row.ref);
          }
        }
        setItems(rows);
        setNext(page.next);
      } catch {
        // Preserve the last successful list during temporary connection loss.
      } finally {
        polling = undefined;
      }
    }
    const timer = window.setInterval(() => void check(), 5000);
    return () => { window.clearInterval(timer); polling?.abort(); };
  }, [identity, view, folder, query, kind, loading, selected, preview, job, error, items, next]);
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
    if (group.length > 100) return void toast.warning(tr("最多选择 100 个文件", "Select up to 100 files"));
    if (group.length > 1 && group.reduce((sum, f) => sum + f.size, 0) > 256 * mib) {
      return void toast.warning(tr("打包上限为 256 MB，请分批下载", "ZIP limit is 256 MB. Download in batches."));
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
      const label = files.length > 1 ? tr("打包下载 ", "Zip ") + files.length + tr(" 个文件", " files") : tr("下载 ", "Download ") + files[0].name;
      update(label, 0);
      await downloadFiles(identity, files, signal, n => update(label, n));
      if (!signal.aborted) {
        setSelected(null);
        void toast.success(tr("已交给浏览器下载", "Download sent to browser"));
      }
    });
  }

  return <section className="file-library" aria-label={tr("文件库", "Library")}>
    {context}
    {views.length > 1 && <Segmented<View> block value={view} onChange={key => browse(key)}
      options={views.map(key => ({ value: key, label: labels[key] }))} />}
    <div className="files-filter">
      <Input type="search" allowClear prefix={<Search size={17} />} placeholder={placeholder} aria-label={placeholder}
        value={query} maxLength={128} onChange={e => setQuery(e.target.value)} />
      <Dropdown trigger={["click"]} menu={{
        selectable: true, selectedKeys: [kind || tr("全部", "All")], onClick: ({ key }) => setKind(key === tr("全部", "All") ? "" : key),
        items: [tr("全部", "All"), ...Object.keys(icons)].map(key => ({ key, label: kindLabel(key) })),
      }}>
        <Button aria-label={tr("文件类型 ", "File type ") + (kindLabel(kind) || tr("全部", "All"))} icon={<ListFilter size={17} />}>{kindLabel(kind) || tr("类型", "Type")}</Button>
      </Dropdown>
    </div>
    {view === "folders" && <div className="files-trail" aria-label={tr("目录路径", "Path")}>
      <Button type="text" onClick={() => browse("folders")}>{tr("全部目录", "All folders")}</Button>
      {trail.map((item, i) => <div key={item.ref}>
        <ChevronRight size={14} />
        <Button type="text" onClick={() => browse("folders", trail.slice(0, i + 1))}>
          <span className="truncate">{item.name}</span>
        </Button>
      </div>)}
    </div>}
    <div className="spread files-toolbar">
      <small>{selected ? tr(`已选 ${itemCount(selected.length)}`, `${itemCount(selected.length)} selected`) : itemCount(items.length, !!next)}</small>
      <Button type="text" disabled={!selected && !items.some(i => !i.folder && i.size <= 512 * mib)}
        onClick={() => setSelected(selected ? null : [])}>{selected ? tr("取消多选", "Cancel selection") : tr("多选", "Select")}</Button>
    </div>
    <div className="group">
      {items.map(item => {
        const checked = selected?.some(f => f.ref === item.ref);
        const tooLarge = item.size > 512 * mib;
        return <div className="line" key={item.ref}>
          <button type="button" className="files-item"
            disabled={!!selected && (!!item.folder || tooLarge)} aria-pressed={selected ? checked : undefined}
            onClick={() => item.folder ? browse("folders", [...trail, item]) : selected ? toggle(item) : setPreview(item)}>
            {selected && !item.folder && (checked ? <CheckCircle2 color="var(--info)" size={20} /> : <Circle size={20} />)}
            <FileSymbol item={item} />
            <span className="rowbody">
              <strong className="truncate">{item.name}</strong>
              {!item.folder && <span className="meta">
                <span>{size(item.size)}</span>
                {!!item.modified && <time>{relativeTime(item.modified)}</time>}
                {item.inbox && <span>{tr("收件夹", "Inbox")}</span>}
                {item.project && <span className="truncate">{item.project}</span>}
              </span>}
            </span>
            {item.folder && <ChevronRight size={17} />}
          </button>
          {!selected && !item.folder && <Button type="text" className="icon" icon={<Download size={19} />}
            aria-label={tr("下载 ", "Download ") + item.name} disabled={tooLarge} onClick={() => download([item])} />}
        </div>;
      })}
    </div>
    {error ? <Alert type="error" title={error} action={<Button onClick={() => void load(next)}>{tr("重试", "Retry")}</Button>} /> :
      next ? <Button block loading={loading} onClick={() => void load(next)}>{tr("加载更多", "More")}</Button> :
      loading ? <Empty>{tr("正在读取文件…", "Loading files…")}</Empty> :
      !items.length && <Empty>{query || kind ? tr("没有匹配的文件", "No matches") : view === "folders" ? tr("此目录为空", "Empty folder") : tr("暂无文件", "No files")}</Empty>}
    {selected && <div className="spread files-selection">
      <small>{itemCount(selected.length)} · {size(selected.reduce((sum, f) => sum + f.size, 0))}</small>
      <Button type="primary" icon={<Download size={17} />} disabled={!selected.length} onClick={() => download(selected)}>
        {selected.length > 1 ? tr("打包下载", "ZIP") : tr("下载", "Download")}</Button>
    </div>}
    {preview && <Preview identity={identity} item={preview} close={() => setPreview(undefined)} download={() => download([preview])} />}
    {(job || failure) && <Drawer open placement="bottom" size="auto" title={failure ? tr("传输失败", "Transfer failed") : tr("文件传输", "Transfer")}
      onClose={() => { transfer.current?.abort(); setFailure(""); }}>
      {failure ? <Notice text={failure} /> : job &&
        <Transfer label={job.label} percent={job.percent} cancel={() => transfer.current?.abort()} />}
    </Drawer>}
  </section>;
}
