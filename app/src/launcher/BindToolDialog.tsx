import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { X } from "lucide-react";
import { loadConfig, saveConfig } from "@/api/config";
import { BUILTIN_FEATURES, type BuiltinFeature } from "@/builtins/catalog";
import { ShortcutOptions, shortcutForSave, shortcutLabel } from "@/components/ShortcutOptions";
import { Button, Modal, Select, isSelectPopupTarget } from "@/components/ui/controls";
import { t } from "@/i18n";
import { nativeMessage } from "@/nativeMessage";
import { isMacPlatform, launcherKey } from "@/platform/shortcuts";
import { actionDisplayName, KEY_ROWS, type KeyboardConfig, type KeyId, type BindingShortcut } from "@/types/actions";
import { activePageKey, bindTool, newPageName, savedBindingKey, toolSlots } from "./keyBinding";
import "./bindTool.css";

interface Props {
  feature: BuiltinFeature;
  dismiss: () => void;
  onSaved: (message: string) => void;
}

export function BindToolDialog({ feature, dismiss, onSaved }: Props) {
  const [base, setBase] = useState<KeyboardConfig>();
  const [attempt, reload] = useState(0);
  const [error, report] = useState("");
  const [saving, setSaving] = useState(false);
  const title = t("绑定到键盘", "Bind to keyboard");
  const cancel = () => { if (!saving) dismiss(); };

  useEffect(() => {
    let active = true;
    loadConfig().then(config => { if (active) setBase(config); })
      .catch(reason => { if (active) report(nativeMessage(reason)); });
    return () => { active = false; };
  }, [attempt]);

  async function save(next: KeyboardConfig, message: string) {
    if (!base || saving) return;
    setSaving(true);
    try {
      const saved = await saveConfig(base, next);
      localStorage.setItem(savedBindingKey, String(saved.revision));
      onSaved(message);
    } catch (reason) {
      report(nativeMessage(reason));
      setSaving(false);
    }
  }

  return <Modal className="bind-tool" aria-label={title} dismiss={cancel}
    onClick={event => { if (event.target === event.currentTarget) cancel(); }}>
    <div className="bind-tool-heading">
      <strong>{title} · {BUILTIN_FEATURES[feature].name}</strong>
      <Button variant="ghost" density="compact" disabled={saving} aria-label={t("关闭", "Close")} onClick={cancel}><X size={16}/></Button>
    </div>
    {error ? <div className="bind-tool-reload">
      <span role="alert">{error}</span>
      <Button onClick={() => { report(""); setBase(undefined); reload(n => n + 1); }}>{t("重新载入", "Reload")}</Button>
    </div> : base ? <ToolEditor config={base} feature={feature} save={save} saving={saving} cancel={cancel}/>
      : <span role="status">{t("正在载入键盘…", "Loading keyboard…")}</span>}
  </Modal>;
}

function ToolEditor({ config, feature, save, saving, cancel }: {
  config: KeyboardConfig; feature: BuiltinFeature; save: (next: KeyboardConfig, message: string) => void;
  saving: boolean; cancel: () => void;
}) {
  const pages = config.pages;
  const active = Number(localStorage.getItem(activePageKey));
  const slots = toolSlots(config, feature);
  const [source, setSource] = useState(() => Math.max(0, slots.findIndex(slot => slot.page === active)));
  const from = slots[source];
  const [page, setPage] = useState(() => from?.page ?? (pages[active] ? active : 0));
  const [key, setKey] = useState<KeyId | undefined>(from?.key);
  const [issue, report] = useState("");
  const editor = useRef<HTMLFieldSetElement>(null);
  useEffect(() => { editor.current?.focus(); }, []);
  const confirm = useRef<HTMLButtonElement>(null);
  function scopeAt(index: number): BindingShortcut {
    const slot = slots[index];
    return slot ? pages[slot.page].keys[slot.key]?.shortcut ?? { scope: "global" } : { scope: "keyboard" };
  }
  const [shortcut, setShortcut] = useState(() => scopeAt(source));
  const newName = newPageName(pages);
  const name = pages[page]?.name ?? newName;
  const occupied = (id: KeyId) => from?.page === page && from.key === id ? null : pages[page]?.keys[id]?.action;
  const full = KEY_ROWS.every(row => row.every(occupied));
  const missingApp = isMacPlatform() && shortcut.scope === "app" && !/^\/(?:[^/]+\/)*[^/]+\.app$/i.test(shortcut.app ?? "");
  const moving = from && (from.page !== page || from.key !== key);
  const summary = key ? name + " · " + shortcutLabel(key, shortcut, config.macCtrlShortcuts ?? true) : "";

  function choose(id: KeyId) {
    const taken = occupied(id);
    if (taken) {
      setKey(undefined);
      report(t(`${id} 已绑定“${taken.name}”`, `${id} is assigned to ${taken.name}`));
      return;
    }
    report("");
    setKey(id);
    requestAnimationFrame(() => confirm.current?.focus());
  }

  function press(e: KeyboardEvent) {
    if (saving || isSelectPopupTarget(e.target) || (e.target as Element).closest("input, .dl-select")) return;
    const id = launcherKey(e.nativeEvent) as KeyId | undefined;
    if (id) { e.preventDefault(); choose(id); }
  }

  function submit() {
    if (!key || missingApp || saving) return;
    try {
      const next = bindTool(config, feature, from, { page, key }, shortcutForSave(shortcut));
      save(next, t("已绑定 · ", "Bound · ") + summary);
    } catch (error) { report(nativeMessage(error)); }
  }

  return <fieldset ref={editor} tabIndex={-1} disabled={saving} onKeyDown={press}>
    <div className="bind-tool-pages">
      {slots.length > 0 && <Select aria-label={t("已有绑定", "Existing binding")} value={source}
        options={[...slots.map((s, i) => ({ value: String(i), label: t("原位置 · ", "From · ") + pages[s.page].name + " / " + s.key })),
          { value: String(slots.length), label: t("添加另一处绑定", "Add another binding") }]}
        onValueChange={value => {
          const i = Number(value);
          setSource(i); setShortcut(scopeAt(i)); setPage(slots[i]?.page ?? (pages[active] ? active : 0));
          setKey(slots[i]?.key); report("");
        }}/>}
      <Select aria-label={t("目标键盘页", "Destination page")} value={page} disabled={!pages.length}
        options={[...pages.map((p, i) => ({ value: String(i), label: p.name })),
          { value: String(pages.length), label: t("新建 · ", "Create · ") + newName }]}
        onValueChange={value => {
          const i = Number(value);
          setPage(i); setKey(i === from?.page ? from.key : undefined); report("");
        }}/>
    </div>
    <div className="bind-tool-keys" role="group" aria-label={t("选择按键", "Choose a key")}>
      {KEY_ROWS.map(row => <div key={row[0]}>{row.map(id => {
        const action = occupied(id);
        const label = action ? id + " · " + actionDisplayName(action) : id;
        return <Button key={id} title={label} aria-label={label} density="compact"
          variant={key === id ? "primary" : "secondary"} aria-pressed={key === id}
          disabled={!!action} onClick={() => choose(id)}>{id}</Button>;
      })}</div>)}
    </div>
    <ShortcutOptions shortcut={shortcut} update={value => { setShortcut(value); report(""); }} report={report}/>
    <div className="bind-tool-footer">
      <span role="status" title={summary}>{issue || (full ? t("此页已满，请换页或新建。", "Page full. Choose or create another.")
        : missingApp ? t("请选择前台应用。", "Select the active app.")
        : summary || t("按下或点击一个空键", "Press or click an empty key"))}</span>
      <Button onClick={cancel}>{t("取消", "Cancel")}</Button>
      <Button ref={confirm} variant="primary" disabled={!key || missingApp || saving} onClick={submit}>
        {moving ? t("移动绑定", "Move binding") : t("保存", "Save")}
      </Button>
    </div>
  </fieldset>;
}
