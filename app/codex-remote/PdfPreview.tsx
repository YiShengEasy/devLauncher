/// <reference types="vite/client" />
import { useEffect, useRef, useState } from "react";
import { Button, Spin } from "antd";
import type { PDFDocumentProxy, PDFDocumentLoadingTask, RenderTask } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { Notice } from "./common";

export function PdfPreview({ blob }: { blob: Blob }) {
  const [doc, setDoc] = useState<PDFDocumentProxy>();
  const [number, setNumber] = useState(1);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let closed = false;
    let task: PDFDocumentLoadingTask | undefined;
    void (async () => {
      const [pdf, data] = await Promise.all([import("pdfjs-dist"), blob.arrayBuffer()]);
      if (closed) return;
      pdf.GlobalWorkerOptions.workerSrc = workerUrl;
      task = pdf.getDocument({ data, useWasm: false, useSystemFonts: true,
        maxImageSize: 20_000_000, enableXfa: false });
      const next = await task.promise;
      if (!closed) setDoc(next);
    })().catch(() => {
      if (!closed) setError("无法预览此 PDF，请下载原件查看。");
    });
    return () => { closed = true; void task?.destroy(); };
  }, [blob]);
  useEffect(() => {
    const target = canvas.current;
    if (!doc || !target) return;
    let closed = false, render: RenderTask | undefined;
    setBusy(true);
    void doc.getPage(number).then(async page => {
      if (closed) return;
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: Math.min(1600 / base.width, 2400 / base.height) });
      target.width = Math.ceil(viewport.width);
      target.height = Math.ceil(viewport.height);
      render = page.render({ canvas: target, viewport });
      await render.promise;
      if (!closed) setBusy(false);
      page.cleanup();
    }).catch(() => { if (!closed) setError("此页无法预览，请下载原件查看。"); });
    return () => { closed = true; render?.cancel(); };
  }, [number, doc]);

  if (error) return <Notice text={error} />;
  return <>
    <div className="spread" style={{ marginBottom: 12 }}>
      <Button disabled={busy || number === 1} onClick={() => setNumber(number - 1)}>上一页</Button>
      {busy ? <Spin size="small" /> : <span>{number} / {doc?.numPages}</span>}
      <Button disabled={busy || number === doc?.numPages} onClick={() => setNumber(number + 1)}>下一页</Button>
    </div>
    <canvas ref={canvas} aria-label={"PDF 第 " + number + " 页"} style={{ width: "100%", height: "auto" }} />
  </>;
}
