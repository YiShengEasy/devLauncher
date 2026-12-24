import { invoke } from "@tauri-apps/api/core";
import { fileOptions, type FileOption } from "@/launcher/fileOptions";
import { getPhoneTargets, sendToPhone, SendToPhone, type PhoneTarget } from "@/launcher/SendToPhone";
import { nativeMessage } from "@/nativeMessage";
import { isWindowsPlatform } from "@/platform/shortcuts";
import { t as tr } from "../i18n";
import { Button } from "@/components/ui/controls";
import type { DragDropEvent } from "@tauri-apps/api/webview";
import { useEffect, useRef, useState } from "react";
import {
  Archive, ArrowRight, Check, ChevronDown, ChevronUp, CircleAlert, CodeXml, Copy, Database, Eye, File, FileImage, FileMusic,
  Files, FileSpreadsheet, FileText, FileVideo, Folder, FolderKanban, Library, LoaderCircle, Minimize2,
  QrCode, ScanText, Scissors, Settings2, Smartphone, Star, Terminal, Undo2, X, type LucideIcon,
} from "lucide-react";
import { hub, type Mode } from "@/builtins/filehub/api";

const destinations = [
  { mode: "archive", label: tr("智能归档", "Organize"), detail: tr("自动识别 · 优先引用", "Auto-link project"), hint: tr("松开以智能归档", "Drop to organize"), icon: Archive },
  { mode: "favorite", label: tr("常用文件", "Favorites"), detail: tr("仅保存引用", "Keep link only"), hint: tr("松开以收藏原件", "Drop to favorite"), icon: Star },
  { mode: "project", label: tr("项目资料", "Projects"), detail: tr("按项目引用", "Link to project"), hint: tr("松开后选择项目", "Drop to select"), icon: FolderKanban },
  { mode: "temporary", label: tr("暂存区", "Staging"), detail: tr("稍后拖出", "Drag out later"), hint: tr("松开以暂存原件", "Drop to stage"), icon: Files },
] as const;

type Position = { x: number; y: number };

// WebView2 supplies physical client pixels. AppKit supplies points even on Retina.
function dropPosition({ x, y }: Position): Position {
  const scale = isWindowsPlatform() ? globalThis.devicePixelRatio || 1 : 1;
  return { x: x / scale, y: y / scale };
}

function leafName(path: string) {
  const parts = path.split(isWindowsPlatform() ? /[\\/]/ : "/");
  return parts.filter(Boolean).pop() || path;
}

function parentFolder(path: string, name: string) {
  const parent = path.slice(0, -name.length);
  // C:\ must stay absolute. C: alone resolves relative to that drive's working directory.
  return parent === "/" || parent.endsWith(":\\") || parent.endsWith(":/") ? parent : parent.slice(0, -1);
}

// The compact island and header always archive.
export function modeAt({ x, y }: Position, width: number): Mode {
  if (width < 200 || y < 24 || y >= 116 || x < 0 || x >= width) return "archive";
  return destinations[Math.floor(x * destinations.length / width)].mode;
}

// A gap, a clipped corner, or a device that loaded under a still pointer
// must not count as a release. Wry already converted the origin to top left.
export function phoneAt({ x, y }: Position, width: number, dropping: boolean) {
  if (width < 360 || y < 116 || x < 0 || x >= width || typeof document === "undefined") return;
  const node = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-island-phone]");
  if (!node || (dropping && node.dataset.selected !== "true")) return;
  return node.dataset.islandPhone;
}

function busy(device: PhoneTarget) {
  const delivery = device.delivery;
  return !!delivery && delivery.expires > Date.now() &&
    ["waiting", "transferring", "sent"].includes(delivery.status);
}

async function phones() {
  const { running, supported, devices } = await getPhoneTargets();
  return running && supported ? devices.filter(device => device.id) : [];
}

export type FilePanel =
  | { type: "drag"; count: number; name?: string; folder?: boolean; mode: Mode | null; phones?: PhoneTarget[]; phone?: string }
  | { type: "project"; paths: string[]; projects: string[]; warning?: string }
  | { type: "saving"; message: string }
  | { type: "result"; message: string; error?: string; undo?: string; view?: string; summary?: string; folder?: string; environment?: string; file?: { name: string; id: number } };

export function createFileTransfers(
  render: (panel: FilePanel | null) => void,
  pin: (pinned: boolean, height?: number) => void,
  hitPhone = phoneAt,
) {
  let panel: FilePanel | null = null;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let count = 0;
  let previous: FilePanel | null = null;
  let skipped = 0;
  let drag: { path: string } | undefined;

  function extraRows(value: FilePanel | null) {
    // Two rows fit the compact panel. Native expansions add 52px each.
    if (value?.type === "project") return Math.min(3, Math.max(0, Math.ceil(value.projects.length / 3) - 2));
    return value?.type === "drag" ? Math.min(3, Math.ceil((value.phones?.length || 0) / 3)) : 0;
  }

  function present(next: FilePanel | null) {
    if (disposed) return;
    clearTimeout(timer);
    if (next?.type === "drag" && panel?.type === "result") previous = panel;
    if (next?.type !== "drag") { previous = null; drag = undefined; }
    if (skipped && next?.type === "result") {
      next.error = [next.error, tr("忙碌期间另有 ", "Skipped ") + skipped + tr(" 个文件未收录，请重新拖入", " files while busy. Drop them again.")].filter(Boolean).join(" · ");
      skipped = 0;
    }
    const rows = extraRows(next);
    const resize = extraRows(panel) !== rows;
    const pinChanged = !!panel !== !!next;
    panel = next;
    render(next);
    if (resize && next) pin(true, 116 + rows * 52);
    else if (pinChanged) pin(!!next);
    if (next?.type === "result") timer = setTimeout(dismiss, next.undo || next.error || next.folder || next.file ? 8000 : 2500);
  }

  function dismiss() {
    if (panel?.type !== "saving") present(null);
  }

  function failure(error: unknown) {
    present({ type: "result", message: tr("文件操作失败", "File operation failed"), error: nativeMessage(error) });
  }

  async function discoverPhones(active: { path: string }) {
    try {
      if (isWindowsPlatform() || !await invoke<boolean>("island_phone_candidate", { path: active.path })) {
        if (active === drag && await invoke<boolean>("island_folder", { path: active.path }) &&
            active === drag && panel?.type === "drag") present({ ...panel, folder: true });
        return;
      }
      if (active !== drag || disposed) return;
      const devices = await phones();
      if (active === drag && panel?.type === "drag" && devices.length) present({ ...panel, phones: devices });
    } catch { /* A disconnected service should never prevent normal imports. */ }
  }

  async function deliver(path: string, device: PhoneTarget) {
    present({ type: "saving", message: tr("正在投递到 ", "Sending to ") + device.name + "…" });
    const message = tr("未发送到手机", "Not sent to phone");
    let staged: Extract<FilePanel, { type: "result" }> = { type: "result", message };
    try {
      const eligible = await invoke<boolean>("island_phone_candidate", { path });
      const current = eligible && (await phones()).find(item => item.id === device.id);
      if (disposed) return;
      if (!current || current.name !== device.name || busy(current)) {
        present({ ...staged, error: tr("设备或文件不可用，请重新拖入", "Device or file unavailable. Drop again.") });
        return;
      }
      // Stage by reference. A device receives only the offer for this exact
      // new library ID, never a path or an unrelated previous selection.
      const result = await hub.add([path], "temporary");
      const id = result.ids[0];
      if (disposed) return;
      if (result.errors.length || result.ids.length !== 1 || !Number.isSafeInteger(id) || id <= 0) {
        present({ ...staged, error: result.errors.join(" · ") || tr("暂存失败", "Could not stage file") });
        return;
      }
      staged = { ...staged, message: tr("已暂存，未发送", "Staged, not sent"), view: "temporary",
        undo: result.undo, file: { id, name: leafName(path) } };
      await sendToPhone(id, device.id);
      present({ type: "result", view: "temporary", file: staged.file,
        message: tr("已暂存 · 请在 10 分钟内用 ", "Staged · Receive on ") + device.name + " · " + device.id.slice(0, 6) + tr(" 接收", " within 10 minutes") });
    } catch {
      present({ ...staged, error: tr("请检查手机连接和文件权限", "Check phone access and file permissions.") });
    }
  }

  async function save(paths: string[], mode: Mode, project = "") {
    present({ type: "saving", message: tr("正在收录 ", "Adding ") + paths.length + tr(" 个文件…", " files…") });
    try {
      const storage = mode === "archive" || mode === "project" ? "reference" : mode;
      const result = await hub.add(paths, storage, project);
      const title = paths.length === 1 ? leafName(paths[0]) : "";
      present({
        type: "result", message: result.message || tr("未收录文件", "Files skipped"),
        view: project ? "project:" + project : mode,
        summary: paths.length > 1 && !result.errors.length
          ? paths.slice(0, 3).map(leafName).join("  ·  ") + (paths.length > 3 ? " …" : "")
          : undefined,
        file: title && result.ids.length === 1 ? { id: result.ids[0], name: title } : undefined,
        error: result.errors.join(" · "), undo: result.undo,
      });
    } catch (error) { failure(error); }
  }

  async function chooseProject(paths: string[]) {
    present({ type: "saving", message: tr("正在读取项目…", "Loading projects…") });
    try {
      const projects = [...new Set((await hub.state()).projects.filter(Boolean))];
      if (projects.length) present({ type: "project", paths, projects });
      else present({ type: "result", message: tr("未收录文件", "Files skipped"), error: tr("请先在工作台添加项目", "Add a project first") });
    } catch (error) { failure(error); }
  }

  return {
    async handle(event: DragDropEvent, width: number) {
      if (disposed) return;
      if (panel?.type === "saving" || panel?.type === "project") {
        if (event.type === "drop") {
          if (panel.type === "saving") skipped += event.paths.length;
          else present({ ...panel, warning: tr("请先选择项目，再拖入其他文件", "Select a project before adding more files") });
        }
        return;
      }
      if (event.type === "leave") {
        count = 0;
        if (panel?.type === "drag") present(previous);
        return;
      }
      const position = dropPosition(event.position);
      const mode = modeAt(position, width);
      if (event.type !== "drop") {
        if (event.type === "enter") {
          count = event.paths.length;
          drag = count === 1 ? { path: event.paths[0] } : undefined;
          const name = drag && leafName(drag.path);
          const environment = isEnvironment(name);
          if (count) present({ type: "drag", count, mode, name, ...(environment && { folder: true }) });
          if (environment) return;
          if (drag) await discoverPhones(drag);
          return;
        }
        if (!count || panel?.type !== "drag") return;
        if (panel.phones && position.y >= 116) {
          const hit = hitPhone(position, width, false);
          const phone = panel.phones.find(device => device.id === hit && !busy(device))?.id;
          if (panel.mode !== null || panel.phone !== phone) present({ ...panel, mode: null, phone });
        } else if (panel.mode !== mode) {
          present({ ...panel, mode, phone: undefined });
        }
        return;
      }
      count = 0;
      if (panel?.type === "drag" && panel.phones && position.y >= 116) {
        const hit = hitPhone(position, width, true);
        const selected = panel.phone;
        const target = panel.phones.find(device => device.id === hit && device.id === selected && !busy(device));
        if (!target || !drag || event.paths.length !== 1 || drag.path !== event.paths[0]) {
          present({ type: "result", message: tr("未发送到手机", "Not sent to phone"),
            error: tr("请移至设备高亮后再松开", "Release over a highlighted phone.") });
          return;
        }
        return deliver(drag.path, target);
      }
      if (!event.paths.length) {
        present({ type: "result", message: tr("没有收到文件", "No files received"), error: tr("请先将文件保存到本机", "Save the files locally first") });
        return;
      }
      if (event.paths.length === 1) {
        const path = event.paths[0];
        present({ type: "saving", message: tr("正在检查文件…", "Checking file…") });
        try {
          // Route environment files by folder only. Never copy their contents into the library.
          const name = leafName(path);
          if (isEnvironment(name)) {
            present({ type:"result", environment:name, folder:parentFolder(path, name), message:tr("环境文件 · 选择项目配置","Environment file · Choose Config") });
            return;
          }
          if (await invoke<boolean>("island_folder", { path })) {
            present({ type: "result", folder: path, message: name });
            return;
          }
        } catch (error) { failure(error); return; }
        if (disposed) return;
      }
      if (mode === "project") await chooseProject(event.paths);
      else await save(event.paths, mode);
    },
    select(project: string) {
      if (panel?.type === "project" && panel.projects.includes(project)) return save(panel.paths, "project", project);
    },
    phoneOpen(active: boolean) {
      clearTimeout(timer);
      if (!active && panel?.type === "result" && !disposed) timer = setTimeout(dismiss, 8000);
    },
    async apply(option: FileOption) {
      if (panel?.type !== "result") return;
      const current = panel;
      present({ type: "saving", message: option.label + "…" });
      try {
        const result = await option.run();
        if (current.folder) present(null);
        else present({ ...current, error: undefined,
          message: result || current.message });
      } catch (error) { present({ ...current, error: nativeMessage(error) }); }
    },
    async undo() {
      if (panel?.type !== "result" || !panel.undo) return;
      const token = panel.undo;
      present({ type: "saving", message: tr("正在撤销…", "Undoing…") });
      try {
        await hub.undo(token);
        present({ type: "result", message: tr("已撤销收录", "Import undone") });
      } catch (error) { failure(error); }
    },
    dismiss,
    failure,
    dispose() {
      disposed = true;
      clearTimeout(timer);
    },
  };
}

function isEnvironment(name = "") {
  return /^\.env(?:\.|$)/i.test(name);
}

function fileStyle(name: string): [LucideIcon, string] {
  const ext = name.lastIndexOf(".") > 0 ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  if (/^(png|jpe?g|webp|gif|heic|avif|bmp|tiff?|svg)$/.test(ext)) return [FileImage, "image"];
  if (/^(mp4|mov|m4v|webm|avi|mkv)$/.test(ext)) return [FileVideo, "video"];
  if (/^(mp3|m4a|wav|aac|flac|ogg)$/.test(ext)) return [FileMusic, "video"];
  if (/^(csv|xlsx?|numbers)$/.test(ext)) return [FileSpreadsheet, "sheet"];
  if (/^(zip|7z|rar|tar|gz|dmg)$/.test(ext)) return [Archive, "archive"];
  if (/^(ts|tsx|js|jsx|json|sql|rs|py|swift|vue|css|html|ya?ml|toml)$/.test(ext)) return [CodeXml, "code"];
  if (ext === "pdf") return [FileText, "pdf"];
  if (/^(docx?|pptx?|txt|rtf|md|markdown|pages|key)$/.test(ext)) return [FileText, "document"];
  return [File, "file"];
}

const actionIcons: Record<string, LucideIcon> = {
  project: FolderKanban, config: Settings2, finder: Folder, explorer: Folder, terminal: Terminal, code: CodeXml, cursor: CodeXml,
  preview: Eye, copy: Copy,
  "copy-image-text": ScanText, "image-qr": QrCode, "pdf-text": Copy, "pdf-split": Scissors,
  "video-frames": FileImage, "video-audio": FileMusic, "video-gif": FileVideo, "zip-extract": Archive,
  "zip-list": Files, "markdown-pdf": FileText, mysql: Database, postgres: Database,
  "image-compress": Minimize2, "video-compress": Minimize2, "pdf-compress": Minimize2,
};

function ResultIcon({ panel }: { panel: Extract<FilePanel, { type: "result" }> }) {
  const [image, setImage] = useState("");
  const [Icon, tone] = panel.folder ? [Folder, "archive"] : panel.file ? fileStyle(panel.file.name)
    : panel.error ? [CircleAlert, "pdf"] : panel.view ? [Files, "document"] : [Check, "sheet"];
  const id = panel.file?.id;
  useEffect(() => {
    if (!id || tone !== "image") return;
    let live = true;
    void hub.thumbnail(id).then(src => {
      if (live && src.startsWith("data:image/")) setImage(src);
    }).catch(() => { /* Keep the file icon for unsupported or restricted images. */ });
    return () => { live = false; };
  }, [id, tone]);
  return <span className="island-result-icon" data-tone={tone} aria-hidden>
    {image ? <img alt="" draggable={false} src={image}/> : <Icon size={26}/>}
  </span>;
}

export function FileTransferPanel({ panel, transfers, open }: {
  panel: FilePanel;
  transfers: ReturnType<typeof createFileTransfers>;
  open: (view: string) => void;
}) {
  const windows = isWindowsPlatform();
  const projectGrid = useRef<HTMLDivElement>(null);
  function scrollProjects(direction: number) {
    const grid = projectGrid.current;
    if (grid) grid.scrollBy({ top: direction * grid.clientHeight });
  }
  if (panel.type === "drag") {
    const [Icon, tone] = panel.folder ? [Folder, "archive"] : panel.name ? fileStyle(panel.name) : [Files, "file"];
    if (panel.folder) return <div className="island-transfer-state" role="status">
      <Folder size={30}/><span><strong>{panel.name}</strong>
      {isEnvironment(panel.name) ? tr("松开后选择项目配置", "Drop to choose project settings")
        : tr("松开后选择文件夹操作", "Drop to choose a folder action")}</span>
    </div>;
    return (
      <div className="island-files">
        <div className="island-files-title" role="status" aria-atomic="true">
          <Icon size={14} data-tone={tone}/><span>{panel.name || panel.count + tr(" 个文件", " files")}</span>
          <strong>{panel.phone ? tr("松开发送 · 10 分钟内接收", "Release to send · Receive within 10 min")
            : destinations.find(item => item.mode === panel.mode)?.hint || tr("移至可用设备", "Move over an available phone")}</strong>
        </div>
        <div className="island-destinations">
          {destinations.map(({ mode, label, detail, icon }) => {
            const selected = panel.mode === mode;
            const Destination = icon;
            return (
              <div key={mode} data-mode={mode} data-selected={selected}>
                <Destination size={21} aria-hidden/>
                {selected && <Check className="island-selected-mark" size={16} aria-hidden/>}
                <span>{label}</span>
                <small>{windows && mode === "temporary" ? tr("稍后复制", "Copy later") : detail}</small>
              </div>
            );
          })}
        </div>
        {panel.phones && <div className="island-phone-targets">
          {panel.phones.map(device => {
            const occupied = busy(device);
            const selected = panel.phone === device.id;
            return <div key={device.id} data-island-phone={occupied ? undefined : device.id}
              data-selected={selected} aria-disabled={occupied}>
              <Smartphone size={16} aria-hidden />
              <span>{device.name}</span>
              <small>{occupied ? tr("待接收", "Pending") : "· " + device.id.slice(0, 6)}</small>
            </div>;
          })}
        </div>}
      </div>
    );
  }
  if (panel.type === "saving") return <div className="island-transfer-state" role="status">
    <LoaderCircle size={23}/>{panel.message}
  </div>;
  if (panel.type === "project") return (
    <div className="island-files">
      <div className="island-files-title"><FolderKanban size={15}/>
        <span>{panel.warning || tr("将 ", "Add ") + panel.paths.length + tr(" 个文件关联到项目", " files to project")}</span>
        <strong>{panel.projects.length + tr(" 个项目", " projects")}</strong>
        {panel.projects.length > 18 && <>
          <Button variant="plain" aria-label={tr("上一组项目", "Previous projects")} onClick={() => scrollProjects(-1)}><ChevronUp size={16}/></Button>
          <Button variant="plain" aria-label={tr("下一组项目", "Next projects")} onClick={() => scrollProjects(1)}><ChevronDown size={16}/></Button>
        </>}
        <Button variant="plain" onClick={transfers.dismiss}>{tr("取消", "Cancel")}</Button>
      </div>
      <div className="island-projects" ref={projectGrid}>
        {panel.projects.map(project => (
          <Button variant="plain" key={project} title={project} onClick={() => void transfers.select(project)}><Folder size={15}/><span>{project}</span></Button>
        ))}
      </div>
    </div>
  );
  const { file } = panel;
  const options: FileOption[] = [];
  if (panel.folder) {
    const apps = windows ? [["explorer", tr("文件资源管理器", "File Explorer")]]
      : [["finder", "Finder"], ["terminal", tr("终端", "Terminal")], ["code", "VS Code"], ["cursor", "Cursor"]];
    for (const [id, label] of [["project", tr("项目工作台", "Workbench")], ["config", tr("项目配置", "Config")], ...apps]) {
      options.push({ id, label, run: () => invoke<void>("island_folder", { path: panel.folder, action: id }) });
    }
  } else if (file) {
    const id = windows ? "copy" : "preview";
    options.push({
      id, label: windows ? tr("复制文件", "Copy file") : tr("预览", "Preview"),
      async run() {
        await hub.action([file.id], id);
        if (windows) return tr("已复制文件", "File copied");
      },
    });
    // Quick Look, Swift image/PDF tools and bundle-ID editors are macOS-only.
    options.push(...fileOptions(file).filter(({ id }) => !windows ||
      !/^(?:image-|pdf-|markdown-pdf$|code$|cursor$|textedit$)/.test(id)));
  }
  const project = panel.view?.startsWith("project:") ? panel.view.slice(8) : "";
  const destination = project || destinations.find(item => item.mode === panel.view)?.label;
  const title = file?.name || panel.environment || panel.message;
  const detail = file || panel.environment ? panel.message : panel.folder
    ? tr("文件夹 · 选择打开方式", "Folder · Open with") : panel.summary;
  const subtitle = [destination, detail].filter(Boolean).join("  ·  ");
  return (
    <div className="island-result" role={panel.error ? "alert" : "status"}>
      <div className="island-result-title">
        <ResultIcon key={file?.id} panel={panel}/>
        <div>
          <strong title={title}>{title}</strong>
          {subtitle && <small title={subtitle}>
            {file && !panel.error && <Check size={14}/>}
            <span>{subtitle}</span>
          </small>}
          {panel.error && <small data-error="true" title={panel.error}>
            <CircleAlert size={13}/><span>{panel.error}</span>
          </small>}
        </div>
        {panel.undo && <Button variant="plain" onClick={() => void transfers.undo()}><Undo2 size={14}/>{tr("撤销", "Undo")}</Button>}
        {!panel.folder && <Button variant="plain" onClick={() => open(panel.view || "recent")}><Library size={14}/>{tr("文件库", "Library")}</Button>}
        <Button variant="plain" aria-label={tr("关闭提示", "Dismiss")} onClick={transfers.dismiss}><X size={16}/></Button>
      </div>
      {options.length > 0 && <div className="island-result-actions">
        {options.map(option => {
          const Action = actionIcons[option.id] || ArrowRight;
          return <Button variant="plain" key={option.id}
            onClick={() => void transfers.apply(option)}><Action size={14}/>{option.label}</Button>;
        })}
        {file && !windows && <SendToPhone key={file.id} compact fileId={file.id} onOpenChange={transfers.phoneOpen} />}
      </div>}
    </div>
  );
}
