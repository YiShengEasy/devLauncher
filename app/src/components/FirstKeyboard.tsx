import { useState } from "react";
import { BUILTIN_FEATURES, type BuiltinFeature, type KeyId, type Page } from "@/types/actions";
import { ThemedIcon } from "@/icons/ThemedIcon";
import { t } from "@/i18n";
import { nativeMessage } from "@/nativeMessage";
import { isMacPlatform } from "@/platform/shortcuts";
import { Button, Input } from "./ui/controls";
import "./firstKeyboard.css";

const layouts = [
  { id: "office", label: t("日常办公", "Everyday") },
  { id: "developer", label: t("开发者", "Developer") },
  { id: "blank", label: t("空白键盘", "Blank") },
] as const;

type Layout = typeof layouts[number]["id"];
type Starter = [KeyId, BuiltinFeature];

function choices(layout: Layout, mac: boolean): Starter[] {
  if (layout === "blank") return [];
  if (layout === "developer") return [
    ["W", "operations"], ["T", "terminal"], ["J", "json"], ["M", "quickmemory"],
  ];
  const office: Starter[] = [["V", "clipboard"], ["F", "filehub"], ["S", "screenshot"]];
  if (mac) office.push(["R", "screenrecord"]);
  return office;
}

export function firstKeyboardPage(layout: Layout, excluded: KeyId[], mac: boolean): Page {
  const page: Page = { name: t("常用", "Favorites"), keys: {} };
  for (const [key, feature] of choices(layout, mac)) {
    if (excluded.includes(key)) continue;
    page.keys[key] = {
      action: { type: "builtin", feature, name: BUILTIN_FEATURES[feature].name },
      shortcut: { scope: "keyboard" },
    };
  }
  return page;
}

export function firstBindingHint(page: Page): string {
  const entries = Object.entries(page.keys).filter(([, binding]) => binding.action);
  if (!entries.length) return t("点击任意空键，绑定你的第一个动作。", "Click any empty key to bind your first action.");
  for (const [key, { action }] of entries) {
    if (action?.type === "builtin" && ["clipboard", "filehub", "operations", "json", "quickmemory"].includes(action.feature)) {
      return t(`在此键盘按 ${key}，试试打开${action.name}。`, `Press ${key} here to open ${action.name}.`);
    }
  }
  return t(`已绑定 ${entries.map(([key]) => key).join("、")}，右键可编辑。`, `Bound ${entries.map(([key]) => key).join(", ")}. Right-click to edit.`);
}

interface Props {
  create: (page: Page) => Promise<void>;
  checkSetup: () => void;
}

export function FirstKeyboard({ create, checkSetup }: Props) {
  const [layout, setLayout] = useState<Layout>("office");
  const [excluded, setExcluded] = useState<KeyId[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const mac = isMacPlatform();
  const tools = choices(layout, mac);
  const page = firstKeyboardPage(layout, excluded, mac);
  const empty = Object.keys(page.keys).length === 0;

  async function save() {
    if (saving) return;
    setError("");
    setSaving(true);
    try {
      await create(page);
    } catch (reason) {
      setError(nativeMessage(reason));
      setSaving(false);
    }
  }

  return <section className="keyboard-welcome first-keyboard" aria-labelledby="first-keyboard-title">
    <h2 id="first-keyboard-title">{t("创建你的第一个键盘", "Create your first keyboard")}</h2>
    <p>{t("双击 Ctrl 唤起键盘，按对应的字母就能打开工具。", "Double-tap Ctrl to bring up the keyboard, then press a letter to open its tool.")}</p>
    <div className="first-layouts" role="group" aria-label={t("起始布局", "Starting layout")}>
      {layouts.map(option => <Button key={option.id} variant="plain" aria-pressed={layout === option.id}
        onClick={() => setLayout(option.id)} disabled={saving}>{option.label}</Button>)}
    </div>
    {tools.length ? <fieldset disabled={saving} aria-label={t("选择要绑定的工具", "Choose tools to bind")}>
      {tools.map(([key, feature]) => <label key={key}>
        <kbd>{key}</kbd>
        <ThemedIcon kind={feature} size={19}/>
        {BUILTIN_FEATURES[feature].name}
        <Input type="checkbox" checked={!excluded.includes(key)} onChange={event => {
          setExcluded(event.target.checked ? excluded.filter(id => id !== key) : [...excluded, key]);
        }}/>
      </label>)}
    </fieldset> : <div className="first-blank">
      <ThemedIcon kind="keyboard" size={36}/>
      {t("创建后，点击空键绑定应用、文件或常用工具。", "Click an empty key to bind an app, file or tool after setup.")}
    </div>}
    <div className="first-summary" role="status">
      {empty ? t("将创建空白键盘", "Your keyboard will start empty")
        : t("只在键盘内生效，之后可右键修改。", "Keyboard only. Right-click any key to edit it later.")}
    </div>
    {error && <div role="alert">{error}</div>}
    <div>
      {mac && <Button onClick={checkSetup} disabled={saving}>{t("检查环境与权限", "Check setup and permissions")}</Button>}
      <Button variant="primary" onClick={save} disabled={saving}>
        {saving ? t("正在创建…", "Creating…") : t("创建键盘", "Create keyboard")}
      </Button>
    </div>
  </section>;
}
