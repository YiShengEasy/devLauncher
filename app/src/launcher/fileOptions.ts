import { invoke } from "@tauri-apps/api/core";
import { t } from "../i18n";
import { contentActions, extension, registeredFiles, type FileCandidate } from "./contentRegistry";

export type FileOption = { id: string; label: string; run: (argument?: string) => Promise<string | void> };

const labels: Record<string,string> = {
  "image-compress": t("压缩为 JPG", "Compress to JPG"),
  "image-png": t("转 PNG", "To PNG"),
  "image-jpeg": t("转 JPG", "To JPG"),
  "image-qr": t("复制二维码内容", "Copy QR text"),
  "video-compress": t("压缩视频", "Compress video"),
  "video-gif": t("转 GIF（前 10 秒）", "GIF (first 10s)"),
  "video-audio": t("提取音频", "Extract audio"),
  "pdf-text": t("复制 PDF 文字", "Copy PDF text"),
  "pdf-split": t("逐页拆分", "Split pages"),
  "pdf-merge": t("合并 PDF", "Merge PDFs"),
  "pdf-compress": t("压缩 PDF", "Compress PDF"),
  "zip-list": t("导出文件清单", "Export file list"),
  "zip-extract": t("解压到新目录", "Extract to folder"),
  "json-pretty": t("格式化副本", "Format copy"),
  "json-minify": t("压缩副本", "Minify copy"),
  "markdown-pdf": t("源文导出 PDF", "Source to PDF"),
  mysql: t("在 MySQL 中编辑", "Edit in MySQL"),
  postgres: t("在 PostgreSQL 中编辑", "Edit in PostgreSQL"),
  code: "VS Code", cursor: "Cursor", textedit: "TextEdit",
  pack: t("打包为 ZIP", "Create ZIP"),
  rename: t("批量编号副本", "Number copies"),
  "copy-image-text": t("复制图片文字", "Copy image text"),
  "video-frames": t("视频抽帧", "Extract frames"),
};

const key = (ext: string) => "file-action." + ext;
const defaults = new Map<string,string>();
if (typeof window !== "undefined") window.addEventListener("storage", event => {
  if (!event.key || event.key.startsWith("file-action.")) defaults.clear();
});

function priority(ext: string) {
  if (!ext) return "";
  if (!defaults.has(ext)) {
    if (defaults.size >= 128) defaults.clear();
    try { defaults.set(ext,localStorage.getItem(key(ext)) || ""); }
    catch { defaults.set(ext,""); }
  }
  const id = defaults.get(ext)!;
  return id && (registeredFiles(ext).includes(id) || editors.includes(id)) ? id : "";
}
const editors = ["code","cursor","textedit"];
export function preferred(file: FileCandidate) {
  return priority(extension(file));
}
export function choices(file: FileCandidate) {
  const ids = [...new Set([...registeredFiles(extension(file)),...editors])];
  return ids.map(value=>({value,label:labels[value]}));
}
export function prefer(file: FileCandidate, id: string) {
  const ext = extension(file);
  if (!ext || (id && !choices(file).some(option=>option.value===id))) return;
  if (id) localStorage.setItem(key(ext),id);
  else localStorage.removeItem(key(ext));
  defaults.set(ext,id);
}
export function batchOptions(files: FileCandidate[]) {
  if (files.length<2 || files.length>100 || files.some(f=>f.sensitive || f.missing || !Number.isSafeInteger(f.id) || f.id<=0)) return [];
  const actions = ["pack","rename"];
  if (files.length<=32 && files.every(f=>extension(f)==="pdf")) actions.unshift("pdf-merge");
  return actions.map(id=>option(id, files.map(f=>f.id)));
}
export function fileOptions(file: FileCandidate): FileOption[] {
  const ext = extension(file);
  const ids = registeredFiles(ext);
  const first = priority(ext);
  const ordered = first ? [first,...ids.filter(id=>id!==first)] : ids;
  return ordered.map(id=>option(id,[file.id]));
}
// The search list needs just the first action. Build the rest only when opening its menu.
export function primaryOption(file: FileCandidate) {
  const ext = extension(file);
  const id = priority(ext) || registeredFiles(ext)[0];
  return id ? option(id,[file.id]) : undefined;
}
function option(id:string,fileIds:number[]):FileOption {
  return {
    id, label: labels[id],
    async run(argument) {
      try {
        if (id === "copy-image-text" || id === "video-frames") {
          await invoke<void>(contentActions[id].command, { fileId:fileIds[0] });
          return id==="copy-image-text" ? t("已复制图片文字","Image text copied") : undefined;
        }
        const output = await invoke<string>("run_file_action",{action:id,fileIds,argument});
        if (output) return t("已保存：","Saved: ") + output;
        if (id==="pdf-text" || id==="image-qr") return t("已复制到剪贴板","Copied to clipboard");
      } catch (error) {
        const detail = String(error);
        if (id === "copy-image-text") {
          if (detail.includes("No text recognized")) throw t("未识别到文字", "No text recognized");
          if (detail.includes("Image exceeds")) throw t("图片过大，限制为 16 MB 和 3200 万像素", "Image limit is 16 MiB and 32 megapixels");
          throw t("无法读取图片文字", "Could not read image text");
        }
        if (detail.includes("video-plugin-unavailable")) {
          throw t("请在插件市场安装并启用官方视频抽帧插件", "Install and enable Video Frame Sampler in the marketplace.");
        }
        if (detail === "The original is already smaller. No copy saved.") throw t("原件更小，未生成副本",detail);
        if (detail === "No readable text found") throw t("未识别到文字或二维码",detail);
        if (detail === "Application unavailable") throw t("未找到对应应用，请先安装",detail);
        if (detail === "Another file task is running") throw t("其他文件正在处理，请稍后重试",detail);
        if (detail === "PDF compression requires macOS 13.4 or later") throw t("压缩 PDF 需要 macOS 13.4 或以上版本",detail);
        throw error;
      }
    },
  };
}
