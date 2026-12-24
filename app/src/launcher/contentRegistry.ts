export const textLimit = 256 * 1024;

export function classifyText(input: string) {
  if (input.length > textLimit) return;
  const text = input.trim();
  if (/^curl\s/i.test(text)) return { kind: "curl", text } as const;
  if (/^(?:\d{10}|\d{13})$/.test(text)) {
    const date = new Date(Number(text) * (text.length === 10 ? 1000 : 1));
    return { kind: "time", date } as const;
  }
  if (/^https?:\/\/[^\s\\]+$/i.test(text)) {
    try {
      const url = new URL(text);
      if (!url.username && !url.password) return { kind: "url", text } as const;
    } catch { return; }
  }
  if (/^[{[]/.test(text)) {
    try {
      JSON.parse(text);
      return { kind: "json", text } as const;
    } catch { return; }
  }
}

// Only the host registers handlers. A plugin manifest cannot grant itself
// clipboard access or receive a path just by claiming an extension.
export type FileCandidate = { id: number; name: string; sensitive?: boolean; missing?: boolean };

export const contentActions = {
  "copy-image-text": {
    accepts: "image", command: "copy_image_text", extensions: ["png", "jpg", "jpeg"],
  },
  "video-frames": {
    accepts: "video", command: "open_video_file", extensions: ["mov", "mp4", "m4v", "webm", "avi", "mkv"],
  },
  "api-draft": { accepts: "curl", command: "open_api_draft" },
} as const;

const byType = new Map<string, readonly string[]>();
function register(extensions: readonly string[], ...actions: string[]) {
  for (const ext of extensions) byType.set(ext, actions);
}
register(["png"], "copy-image-text","image-qr","image-jpeg","image-compress");
register(["jpg","jpeg"], "copy-image-text","image-qr","image-png","image-compress");
register(contentActions["video-frames"].extensions, "video-frames","video-compress","video-gif","video-audio");
register(["pdf"], "pdf-text","pdf-split","pdf-compress");
register(["zip"], "zip-list","zip-extract");
register(["md","markdown"], "markdown-pdf");
register(["sql"], "mysql","postgres");
register(["json"], "json-pretty","json-minify");
register(["vue","tsx","ts","jsx","js","css","rs","py","swift","html","yaml","yml","toml"], "code","cursor");

export function extension(file: FileCandidate) {
  if (file.missing || file.sensitive || !Number.isSafeInteger(file.id) || file.id <= 0) return "";
  const at = file.name.lastIndexOf(".");
  if (at < 1) return "";
  const ext = file.name.slice(at + 1).toLowerCase();
  return /^[a-z0-9_+-]{1,24}$/.test(ext) ? ext : "";
}

export function registeredFiles(ext: string): readonly string[] {
  return byType.get(ext) ?? [];
}
