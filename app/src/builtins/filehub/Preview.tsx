import { kindLabel } from "./model";
import { t as trUi } from "../../i18n";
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
  if (!data) return <small>{trUi("正在载入预览…", "Loading preview…")}</small>;
  if (!image && !data.text) return <small>{busy ? trUi("正在建立索引…", "Indexing…") : trUi("暂无内容预览，可按空格快速查看", "Press Space for Quick Look")}</small>;
  return <>
    {image && <img alt={trUi("图片预览", "Image preview")} draggable={false} src={image}/>}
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
  return <section className="fh-preview" aria-label={trUi("文件预览", "File preview")}>
    <div className="fh-line">
      <FileIcon file={file} grid={false}/>
      <div className="fh-name fh-spacer">
        <strong title={file.name}>{file.name}</strong>
        <small>{kindLabel(file.kind)} · {fileSize(file.size)}</small>
      </div>
      <Button density="compact" variant="ghost" aria-label={trUi("关闭预览栏", "Close preview pane")} onClick={close}><X size={15}/></Button>
    </div>
    {file.missing ? <small>{trUi("文件位置已失效", "File missing")}</small>
      : file.sensitive ? <small>{trUi("敏感文件已隐藏内容", "Sensitive content hidden")}</small>
      : image || text ? <Excerpt key={[file.id, file.modified, file.size, file.indexed, state.settings.content, state.settings.ocr].join("-")}
          id={file.id} busy={state.busy}/>
      : <small>{trUi("按空格快速查看原文件", "Press Space to preview the original")}</small>}
    <div className="fh-line">
      <strong className="fh-spacer">{trUi("文件信息", "File info")}</strong>
      <Button variant="ghost" density="compact" onClick={details}><Info size={14}/>{trUi("详情", "Details")}</Button>
    </div>
    <dl>
      {!!projects.length && <><dt>{trUi("项目", "Project")}</dt><dd>{projects.join("、")}</dd></>}
      {file.source && <><dt>{trUi("来源", "Source")}</dt><dd>{file.source}</dd></>}
      {!!file.tags.length && <><dt>{trUi("标签", "Tags")}</dt><dd className="fh-tags">{file.tags.map(t => <span key={t}>{t}</span>)}</dd></>}
      {file.modified > 0 && <><dt>{trUi("修改", "Modified")}</dt><dd>{new Date(file.modified).toLocaleString(trUi("zh-CN", "en-US"), { dateStyle: "medium", timeStyle: "short" })}</dd></>}
      <dt>{trUi("位置", "Location")}</dt><dd className="fh-selectable" title={folder}>{folder}</dd>
      {file.note && <><dt>{trUi("备注", "Notes")}</dt><dd className="fh-selectable">{file.note}</dd></>}
    </dl>
  </section>;
}
