import { useEffect, useState } from "react";
import { Info, X } from "lucide-react";
import { Button } from "@/components/ui/controls";
import { hub, type HubFile, type HubState } from "./api";
import { FileIcon } from "./FileList";
import { fileSize } from "./model";

function Excerpt({ id, busy }: { id: number; busy: boolean }) {
  const [data, setData] = useState<Awaited<ReturnType<typeof hub.preview>>>();
  const ready = !!(data?.image || data?.text);
  useEffect(() => {
    if (ready) return;
    let live = true;
    // Skip intermediate selections during keyboard navigation. Retry when OCR finishes.
    const timer = window.setTimeout(() => {
      void hub.preview(id).then(result => {
        if (live) setData(result);
      }).catch(() => {
        if (live) setData({ text: "", image: "" });
      });
    }, 100);
    return () => { live = false; clearTimeout(timer); };
  }, [id, busy, ready]);
  const image = data?.image?.startsWith("data:image/") && data.image;
  if (!data) return <small>正在载入预览…</small>;
  if (!image && !data.text) return <small>{busy ? "正在建立索引…" : "暂无内容预览，可按空格快速查看"}</small>;
  return <>
    {image && <img alt="图片预览" draggable={false} src={image}/>}
    {data.text && <div className="fh-excerpt fh-selectable" tabIndex={0}>{data.text}</div>}
  </>;
}

export function Preview({ file, state, close, details }: {
  file: HubFile; state: HubState; close: () => void; details: () => void;
}) {
  const image = file.kind === "图片";
  const text = file.indexed && state.settings.content;
  const projects = [...new Set([file.project, ...(file.relatedProjects ?? [])].filter(Boolean))];
  const folder = file.path.slice(0, file.path.lastIndexOf("/")) || "/";
  return <section className="fh-preview" aria-label="文件预览">
    <div className="fh-line">
      <FileIcon file={file} grid={false}/>
      <div className="fh-name fh-spacer">
        <strong title={file.name}>{file.name}</strong>
        <small>{file.kind} · {fileSize(file.size)}</small>
      </div>
      <Button density="compact" variant="ghost" aria-label="关闭预览栏" onClick={close}><X size={15}/></Button>
    </div>
    {file.missing ? <small>文件位置已失效</small>
      : file.sensitive ? <small>敏感文件已隐藏内容</small>
      : image || text ? <Excerpt key={[file.id, file.modified, file.size, file.indexed, state.settings.content, state.settings.ocr].join("-")}
          id={file.id} busy={state.busy}/>
      : <small>按空格快速查看原文件</small>}
    <div className="fh-line">
      <strong className="fh-spacer">文件信息</strong>
      <Button variant="ghost" density="compact" onClick={details}><Info size={14}/>详情</Button>
    </div>
    <dl>
      {!!projects.length && <><dt>项目</dt><dd>{projects.join("、")}</dd></>}
      {file.source && <><dt>来源</dt><dd>{file.source}</dd></>}
      {!!file.tags.length && <><dt>标签</dt><dd className="fh-tags">{file.tags.map(t => <span key={t}>{t}</span>)}</dd></>}
      {file.modified > 0 && <><dt>修改</dt><dd>{new Date(file.modified).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" })}</dd></>}
      <dt>位置</dt><dd className="fh-selectable" title={folder}>{folder}</dd>
      {file.note && <><dt>备注</dt><dd className="fh-selectable">{file.note}</dd></>}
    </dl>
  </section>;
}
