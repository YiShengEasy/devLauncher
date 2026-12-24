import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { AppWindow, Blocks, Folder, FolderOpen, Globe, Workflow } from "lucide-react";
import { Button, Input, Modal, Select } from "@/components/ui/controls";
import { BUILTIN_FEATURES } from "@/builtins/catalog";
import { matchingOfficialTemplateId } from "@/api/workflowTemplates";
import type { Action, WorkflowDefinition } from "@/types/actions";
import { isWindowsPlatform } from "@/platform/shortcuts";
import { shortcutLabel, validIslandPath, type IslandShortcut } from "@/entry/islandPreferences";
import { t } from "@/i18n";
import { nativeMessage } from "@/nativeMessage";
import "./islandShortcutEditor.css";

const categories = [
  ["builtin", t("内置工具", "Built-in"), Blocks],
  ["app", t("应用", "App"), AppWindow],
  ["url", t("网站", "Website"), Globe],
  ["folder", t("文件夹", "Folder"), Folder],
  ["workflow", t("工作流", "Workflow"), Workflow],
] as const;
type Category = typeof categories[number][0];
const tools = [
  { value: "search", label: t("搜索", "Search") },
  { value: "calculator", label: t("计算器", "Calculator") },
  ...Object.entries(BUILTIN_FEATURES).map(([value, tool]) => ({ value, label: tool.name, title: tool.description })),
];

function website(text: string) {
  if (!/^https?:\/\//i.test(text)) return;
  try {
    const url = new URL(text);
    if (!url.username && !url.password) return url;
  } catch { /* Show feedback on submit, not while typing. */ }
}

export function IslandShortcutEditor({ initial, items = [], workflows, onSave, onClose }: {
  initial?: IslandShortcut;
  items?: readonly IslandShortcut[];
  workflows: WorkflowDefinition[];
  onSave: (item: IslandShortcut) => string | void;
  onClose: () => void;
}) {
  const windows = isWindowsPlatform();
  const action = initial?.action;
  const savedWorkflow = action?.type === "workflow" ? action.workflowId : "";
  const choices = workflows.filter(w => w.id === savedWorkflow || !matchingOfficialTemplateId(w));
  const [category, setCategory] = useState<Category>(categories.find(([id]) => id === initial?.kind)?.[0] ?? "builtin");
  const toolOptions = tools.filter(tool => !windows || tool.value !== "screenrecord").map(tool => ({
    ...tool, disabled: items.some(item => item.id !== initial?.id && item.kind === tool.value),
  }));
  const [tool, setTool] = useState(() => toolOptions.find(x => x.value === initial?.kind)?.value
    ?? toolOptions.find(x => !x.disabled)?.value ?? "");
  const [workflowId, setWorkflowId] = useState(savedWorkflow || choices.find(w => w.enabled)?.id || "");
  const [paths, setPaths] = useState({
    app: action?.type === "app" ? action.target : "",
    folder: action?.type === "folder" ? action.target : "",
    url: action?.type === "url" ? action.target : "",
  });
  const [label, setLabel] = useState(initial?.label ?? "");
  const [error, setError] = useState("");
  const title = initial ? t("编辑快捷项", "Edit shortcut") : t("添加快捷项", "Add shortcut");
  const workflow = choices.find(w => w.id === workflowId);
  const target = category === "builtin" || category === "workflow" ? "" :
    category === "app" ? paths.app.trim().replace(/\/$/, "") : paths[category].trim();
  const url = category === "url" ? website(target) : undefined;
  const basename = target.split(windows ? /[\\/]/ : "/").filter(Boolean).pop();
  const defaultLabel = category === "builtin" ? shortcutLabel({ id: tool, kind: tool }) :
    category === "workflow" ? workflow?.name :
    category === "url" ? url?.hostname :
    category === "app" ? basename?.replace(windows ? /\.exe$/i : /\.app$/i, "") :
    basename || (target === "/" ? "/" : "");
  const pathTitle = category === "app" ? t("应用路径", "Application path") :
    category === "folder" ? t("文件夹路径", "Folder path") : t("网址", "Website URL");

  async function browse(kind: "app" | "folder") {
    try {
      const result = await open(kind === "folder" ? { directory: true, multiple: false } : {
        directory: false, multiple: false, defaultPath: windows ? undefined : "/Applications",
        filters: [{ name: t("应用", "Applications"), extensions: [windows ? "exe" : "app"] }],
      });
      if (typeof result === "string") {
        setPaths(current => ({ ...current, [kind]: result }));
        setError("");
      }
    } catch (e) { setError(nativeMessage(e)); }
  }

  function save() {
    const custom = label.trim();
    const name = custom || defaultLabel || target;
    let next: Action | undefined;
    switch (category) {
      case "app":
        if (!validIslandPath("app", target)) {
          return setError(windows
            ? t("请选择本机 .exe 应用或填写完整路径。", "Choose a local .exe or enter its full path.")
            : t("请选择 .app 应用或填写完整路径。", "Choose an .app bundle or enter its full path."));
        }
        next = { type: "app", target, name };
        break;
      case "folder":
        if (!validIslandPath("folder", target)) return setError(t("请选择文件夹或填写完整路径。", "Choose a folder or enter its full path."));
        next = { type: "folder", target, name };
        break;
      case "url":
        if (!url) return setError(t("请填写不含账号和密码的 HTTP 或 HTTPS 网址。", "Enter an HTTP or HTTPS address without a username or password."));
        next = { type: "url", target: url.href, name };
        break;
      case "workflow":
        if (!workflow?.enabled) return setError(t("请选择已启用的工作流。", "Choose an enabled workflow."));
        next = { type: "workflow", workflowId: workflow.id, name };
        break;
    }
    const issue = onSave({
      id: initial?.id ?? crypto.randomUUID(),
      kind: category === "builtin" ? tool : category,
      ...(next && { action: next }),
      ...(custom && { label: custom }),
    });
    if (issue) setError(issue);
  }

  return <Modal className="island-shortcut-editor" aria-label={title} dismiss={onClose}>
    <form onSubmit={event => { event.preventDefault(); event.stopPropagation(); save(); }}>
      <h2>{title}</h2>
      <div role="group" aria-label={t("入口类型", "Shortcut type")} className="island-editor-types">
        {categories.map(([id, text, Icon]) => <Button key={id} variant="ghost" aria-pressed={category === id}
          onClick={() => { setCategory(id); setError(""); }}>
          <Icon size={17} aria-hidden="true" />{text}
        </Button>)}
      </div>
      {category === "builtin" ? <div className="island-editor-field">
        <span>{t("选择工具", "Choose tool")}</span>
        <Select aria-label={t("选择工具", "Choose tool")} value={tool} options={toolOptions}
          onValueChange={id => { setTool(id); setError(""); }} />
        {!tool && <span>{t("已添加全部内置工具。", "All built-in tools have been added.")}</span>}
      </div> : category === "workflow" ? <div className="island-editor-field">
        <span>{t("选择工作流", "Choose workflow")}</span>
        <Select aria-label={t("选择工作流", "Choose workflow")} value={workflow?.id ?? ""}
          options={choices.map(w => ({ value: w.id, label: w.name, disabled: !w.enabled }))}
          onValueChange={id => { setWorkflowId(id); setError(""); }} />
        {!choices.some(w => w.enabled) && <span>{t("请先在工作台创建并启用工作流。", "Create and enable a workflow in the workbench first.")}</span>}
      </div> : <div className="island-editor-field">
        <span>{pathTitle}</span>
        <div className="island-editor-path">
          <Input aria-label={pathTitle} value={paths[category]} spellCheck={false}
            placeholder={category === "url" ? "https://example.com" :
              windows ? (category === "app" ? "C:\\Windows\\notepad.exe" : "C:\\Users\\me\\Documents") :
              category === "app" ? "/Applications/Safari.app" : "/Users/me/Documents"}
            onChange={e => { setPaths({ ...paths, [category]: e.target.value }); setError(""); }} />
          {category !== "url" && <Button onClick={() => void browse(category)}>
            <FolderOpen size={15} aria-hidden="true" />{t("浏览", "Browse")}
          </Button>}
        </div>
      </div>}
      <label className="island-editor-field">{t("显示名称（可选）", "Display name (optional)")}
        <Input value={label} maxLength={48} placeholder={defaultLabel || t("使用默认名称", "Use default name")}
          onChange={e => setLabel(e.target.value)} />
      </label>
      {error && <div role="alert">{error}</div>}
      <footer>
        <Button onClick={onClose}>{t("取消", "Cancel")}</Button>
        <Button type="submit" variant="primary" disabled={(category === "workflow" && !workflow?.enabled) || (category === "builtin" && !tool)}>
          {initial ? t("保存", "Save") : t("添加", "Add")}
        </Button>
      </footer>
    </form>
  </Modal>;
}
