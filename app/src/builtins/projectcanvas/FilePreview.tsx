import { Button } from "@/components/ui/controls";
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { MarkdownPreview } from "@/components/MarkdownPreview";
import { fileName } from "./canvasModel";

interface Preview {
  content: string;
  binary: boolean;
  truncated: boolean;
  size: number;
}

export function FilePreview({ path, close }: { path: string; close: () => void }) {
  const [preview, setPreview] = useState<Preview>();
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    invoke<Preview>("project_canvas_preview", { path }).then(
      (result) => { if (live) setPreview(result); },
      (reason) => { if (live) setError(String(reason)); },
    );
    return () => { live = false; };
  }, [path]);
  return <aside className="pc-preview" aria-label="文件预览">
    <header><strong title={path}>{fileName(path)}</strong><Button onClick={close}>关闭预览</Button></header>
    {error && <p role="alert">{error}</p>}
    {!error && !preview && <p>正在读取…</p>}
    {preview && <>
      {(preview.binary || preview.truncated) && <small>
        {preview.binary ? "十六进制预览" : "文本预览"} · {preview.size.toLocaleString()} 字节
        {preview.truncated && (preview.binary ? " · 显示前 256 字节" : " · 显示前 256 KiB")}
      </small>}
      {!preview.binary && /\.(md|markdown|mdown)$/i.test(path)
        ? <MarkdownPreview content={preview.content} expanded />
        : <pre>{preview.content || "空文件"}</pre>}
    </>}
  </aside>;
}
