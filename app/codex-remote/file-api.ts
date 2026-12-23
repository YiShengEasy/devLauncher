import { t as tr } from "./locale";
import { api, readResponse } from "./api";
import { remoteFetch, uploadLink } from "./transport";

export type FileItem = {
  ref: string; name: string; kind: string; size: number; modified: number;
  project?: string; folder?: boolean; inbox?: boolean; receipt?: boolean;
};
type Filters = {
  view: "recent" | "favorite" | "temporary" | "archive" | "folders";
  folder?: string; query?: string; kind?: string; offset?: number;
};
type Progress = (percent: number) => void;
const mib = 1024 * 1024;
export function size(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  const unit = bytes < mib ? 1024 : mib;
  return Number((bytes / unit).toFixed(1)) + (unit === mib ? " MB" : " KB");
}

const chunk = mib / 2;
const binary = "application/octet-stream";
const media = new Map(Object.entries({
  pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", bmp: "image/bmp",
  heic: "image/heic", heif: "image/heif",
  gif: "image/gif", webp: "image/webp", avif: "image/avif", webm: "video/webm", mp4: "video/mp4",
  mov: "video/quicktime", m4v: "video/mp4", ogv: "video/ogg", mp3: "audio/mpeg", wav: "audio/wav",
  m4a: "audio/mp4", ogg: "audio/ogg", aac: "audio/aac", flac: "audio/flac",
}));

export function fileType(name: string) {
  const ext = name.split(".").at(-1)?.toLowerCase() ?? "";
  if (/^(?:txt|log|md|markdown|csv|tsv|java|kt|go|php|py|rb|rs|[cm]?[jt]sx?|c|h|cs|cpp|hpp|m|swift|sql|xml|jsonl?|html?|css|less|scss|vue|svelte|sh|zsh|dart|diff|patch|svg)$/.test(ext)) return "text/plain";
  return media.get(ext) ?? binary;
}

export function listFiles(identity: string, filters: Filters, signal: AbortSignal) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(filters)) if (v !== undefined && v !== "") params.set(k, String(v));
  return api<{ items: FileItem[]; next?: number }>("files?" + params, undefined, identity, signal);
}

async function* parts(identity: string, item: FileItem, signal: AbortSignal) {
  if (item.folder || item.size > 512 * mib) throw Error(tr("请选择 512 MB 以内的文件", "Choose a file under 512 MB"));
  for (let offset = 0; offset < item.size || !offset; offset += chunk) {
    signal.throwIfAborted();
    const params = new URLSearchParams({ ref: item.ref, offset: String(offset) });
    const timeout = AbortSignal.timeout(60000);
    const res = await remoteFetch("file?" + params, identity, {
      signal: AbortSignal.any ? AbortSignal.any([signal, timeout]) : signal,
      credentials: "same-origin", redirect: "error", cache: "no-store", headers: { "X-Codex-Identity": identity },
    });
    if (!res.ok) throw Error((await res.json().catch(() => null))?.error || tr("读取失败，请刷新文件列表", "Refresh the file list"));
    const data = new Uint8Array(await res.arrayBuffer());
    if (data.length !== Math.min(chunk, item.size - offset) || res.headers.get("content-type")?.split(";")[0] !== binary) {
      throw Error(tr("文件内容不完整，请刷新后重试", "Incomplete file. Refresh and retry."));
    }
    signal.throwIfAborted();
    yield data;
  }
}

export async function readFileBlob(identity: string, item: FileItem, signal: AbortSignal, progress: Progress) {
  const buffers: Blob[] = [];
  let received = 0;
  for await (const bytes of parts(identity, item, signal)) {
    buffers.push(new Blob([bytes]));
    received += bytes.length;
    progress(item.size ? received * 100 / item.size : 100);
  }
  return new Blob(buffers, { type: fileType(item.name) });
}

function uniqueName(raw: string, seen: Set<string>) {
  const name = raw.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/^\.+|\.+$/g, "") || tr("文件", "Files");
  const dot = name.lastIndexOf(".");
  let result = name;
  for (let n = 2; seen.has(result.normalize().toLowerCase()); n++) {
    result = dot > 0 ? name.slice(0, dot) + " (" + n + ")" + name.slice(dot) : name + " (" + n + ")";
  }
  seen.add(result.normalize().toLowerCase());
  return result;
}

export async function downloadFiles(identity: string, items: FileItem[], signal: AbortSignal, progress: Progress) {
  const seen = new Set<string>();
  const total = items.reduce((sum, item) => sum + item.size, 0);
  let blob: Blob, name: string;
  if (items.length === 1) {
    name = uniqueName(items[0].name, seen);
    blob = await readFileBlob(identity, items[0], signal, progress);
  } else {
    if (!items.length || items.length > 100 || total > 256 * mib) throw Error(tr("一次最多打包 100 个文件，共 256 MB", "Up to 100 files or 256 MB per ZIP"));
    // Stream a ZIP into browser-owned blobs. Never create an archive on the Mac.
    const { Zip, ZipPassThrough } = await import("fflate");
    const output: Blob[] = [];
    let received = 0;
    const zip = new Zip((error, data) => {
      if (error) throw error;
      output.push(new Blob([data.slice()]));
    });
    for (const item of items) {
      const entry = new ZipPassThrough(uniqueName(item.name, seen));
      zip.add(entry);
      let offset = 0;
      for await (const data of parts(identity, item, signal)) {
        offset += data.length;
        received += data.length;
        entry.push(data, offset === item.size);
        progress(total ? received * 100 / total : 100);
      }
    }
    zip.end();
    blob = new Blob(output, { type: "application/zip" });
    name = tr("DevLauncher 文件.zip", "DevLauncher files.zip");
  }
  signal.throwIfAborted();
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

export async function uploadFile(identity: string, file: File, signal: AbortSignal, progress: Progress, temporary = false) {
  if (file.size > 256 * mib) throw Error(tr("单个文件最多上传 256 MB", "256 MB per file maximum"));
  let token: string | undefined, offset = 0;
  type Receipt = { token?: string; offset: number; done: boolean; name?: string };
  try {
    for (;;) {
      signal.throwIfAborted();
      const bytes = new Uint8Array(await file.slice(offset, offset + chunk).arrayBuffer());
      signal.throwIfAborted();
      const metadata = { name: file.name, size: file.size, offset, token, ...(temporary && { temporary }) };
      // Select a route only between confirmed parts. Never replay an
      // ambiguous write, even if a faster route becomes available.
      const link = uploadLink(identity);
      let receipt: Receipt;
      if (link) {
        const response = await link.request("upload", { metadata, bytes }, AbortSignal.timeout(45000));
        receipt = await readResponse<Receipt>(response, "upload", true);
      } else {
        let raw = "";
        for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
        receipt = await api<Receipt>("upload", { ...metadata, data: btoa(raw) }, identity);
      }
      token = receipt.done ? undefined : receipt.token;
      offset += bytes.length;
      if (receipt.offset !== offset || receipt.done !== (offset === file.size) || (!receipt.done && !token)) {
        throw Error(tr("上传回执不完整，请检查收件夹", "Check the inbox to confirm upload."));
      }
      progress(file.size ? offset * 100 / file.size : 100);
      if (receipt.done) return receipt.name ?? file.name;
    }
  } finally {
    if (token) void api("upload", { cancel: true, token }, identity).catch(() => {});
  }
}
