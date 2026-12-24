import { useEffect, useRef, useState, type PointerEvent } from "react";
import { ChevronLeft, ChevronRight, GripVertical, Pencil, Plus, RotateCcw, X } from "lucide-react";
import { Button, Input, Switch } from "@/components/ui/controls";
import { t } from "@/i18n";
import { useReducedMotion } from "@/motion/useReducedMotion";
import { isMacPlatform } from "@/platform/shortcuts";
import { IslandDock } from "@/entry/IslandDock";
import {
  defaultIslandPreferences, shortcutLabel, useIslandPreferences, type IslandShortcut,
} from "@/entry/islandPreferences";
import type { WorkflowDefinition } from "@/types/actions";
import { useConfirmDialog } from "./ConfirmDialog";
import { IslandShortcutEditor } from "./IslandShortcutEditor";
import "./IslandSettings.css";

type Props = {
  workflows: WorkflowDefinition[];
  editId?: string;
  onEditHandled: () => void;
};

function reorder(items: IslandShortcut[], from: number, to: number) {
  if (from === to || from < 0 || to < 0 || to >= items.length) return items;
  const next = items.slice();
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

export default function IslandSettings({ workflows, editId, onEditHandled }: Props) {
  const [prefs, save] = useIslandPreferences();
  const { items } = prefs;
  const section = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState<IslandShortcut | "new" | null>(null);
  const [drag, setDrag] = useState<{ from: string; to: string } | null>(null);
  const [error, setError] = useState("");
  const saveError = t("无法保存灵动岛设置，请重试。", "Could not save island settings. Try again.");
  const { confirm, dialog } = useConfirmDialog();
  const reduced = useReducedMotion();

  useEffect(() => {
    if (!editId) return;
    section.current?.scrollIntoView({ block: "start" });
    const target = items.find(item => item.id === editId);
    if (target) setEditing(target);
    onEditHandled();
  }, [editId, onEditHandled, items]);

  function update(changes: Partial<typeof prefs>) {
    const saved = save({ ...prefs, ...changes });
    setError(saved ? "" : saveError);
    return saved;
  }

  async function reset() {
    if (await confirm({
      title: t("恢复灵动岛默认设置？", "Reset island settings?"),
      message: t("自定义快捷项将从灵动岛移除，状态显示和动效也会恢复默认。", "This removes custom shortcuts from the island and resets status and motion settings."),
      confirmLabel: t("恢复默认", "Reset"),
    })) update(defaultIslandPreferences);
  }

  // Pointer capture also works when the native webview owns file drag and drop.
  function targetAt(event: PointerEvent) {
    const hit = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-island-item]");
    return hit && section.current?.contains(hit) ? hit.dataset.islandItem : undefined;
  }
  function moved(from: string, to: string) {
    return reorder(items, items.findIndex(item => item.id === from), items.findIndex(item => item.id === to));
  }
  const preview = drag ? { ...prefs, items: moved(drag.from, drag.to) } : prefs;

  return <div ref={section} className="island-settings">
    <div className="island-settings-tools">
      <strong>{t("快捷栏", "Shortcuts")}</strong>
      <Button density="compact" variant="ghost" onClick={reset}>
        <RotateCcw size={13} />{t("恢复默认", "Reset")}
      </Button>
      <Button density="compact" onClick={() => setEditing("new")}>
        <Plus size={14} />{t("添加快捷项", "Add shortcut")}
      </Button>
    </div>
    {error && <p role="alert">{error}</p>}
    <div className="island-settings-preview" role="group" aria-label={t("实时预览", "Live preview")}>
      <IslandDock preferences={preview} preview />
    </div>
    <p>{t("拖动左侧手柄排序。最近和收藏固定在右侧。", "Drag the handles to reorder. Recent and Favorites stay on the right.")}</p>
    <ol className="island-settings-list">
      {items.map((item, index) => {
        const name = shortcutLabel(item);
        const edit = t(`编辑${name}`, `Edit ${name}`);
        const remove = t(`移除${name}`, `Remove ${name}`);
        const earlier = t(`前移${name}`, `Move ${name} earlier`);
        const later = t(`后移${name}`, `Move ${name} later`);
        return <li key={item.id} data-island-item={item.id}
          data-dragging={drag?.from === item.id} data-destination={drag?.to === item.id}>
          <span className="island-settings-grip" aria-hidden="true"
            onPointerDown={event => {
              if (event.button !== 0 || !event.isPrimary) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              setDrag({ from: item.id, to: item.id });
            }}
            onPointerMove={event => {
              if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
              const to = targetAt(event) ?? item.id;
              if (drag?.to !== to) setDrag({ from: item.id, to });
            }}
            onLostPointerCapture={() => setDrag(null)}
            onPointerUp={event => {
              if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
              const to = targetAt(event);
              if (to && to !== item.id) update({ items: moved(item.id, to) });
              setDrag(null);
            }}>
            <GripVertical size={14} />
          </span>
          <Button variant="plain" className="island-settings-name" title={name} aria-label={edit}
            onClick={() => setEditing(item)}><span>{name}</span><Pencil size={12} /></Button>
          <Button variant="ghost" density="compact" aria-label={earlier} title={earlier} disabled={index === 0}
            onClick={() => update({ items: reorder(items, index, index - 1) })}><ChevronLeft size={14} /></Button>
          <Button variant="ghost" density="compact" aria-label={later} title={later} disabled={index === items.length - 1}
            onClick={() => update({ items: reorder(items, index, index + 1) })}><ChevronRight size={14} /></Button>
          <Button className="island-settings-remove" variant="ghost" density="compact" aria-label={remove} title={remove}
            onClick={() => update({ items: items.filter(candidate => candidate.id !== item.id) })}><X size={14} /></Button>
        </li>;
      })}
    </ol>
    <div className="island-settings-signals" role="group" aria-label={t("状态显示", "Status indicators")}>
      <Switch label={t("项目状态", "Project status")} checked={prefs.projects} onCheckedChange={projects => update({ projects })} />
      {isMacPlatform() && <>
        <Switch label={t("Codex 任务", "Codex tasks")} checked={prefs.codex} onCheckedChange={codex => update({ codex })} />
        <Switch label={t("远程连接", "Remote access")} checked={prefs.remote} onCheckedChange={remote => update({ remote })} />
      </>}
    </div>
    <div className="island-settings-ranges">
      <label>{t("波浪放大", "Dock zoom")}
        <Input type="range" min={100} max={150} value={prefs.wave} aria-valuetext={prefs.wave + "%"}
          disabled={reduced} onChange={event => update({ wave: event.currentTarget.valueAsNumber })} />
        <span>{prefs.wave}%</span>
      </label>
      <label>{t("悬停延迟", "Hover delay")}
        <Input type="range" min={0} max={800} step={5} value={prefs.delay} aria-valuetext={prefs.delay + " ms"}
          onChange={event => update({ delay: event.currentTarget.valueAsNumber })} />
        <span>{prefs.delay} ms</span>
      </label>
    </div>
    {reduced && <p>{t("系统已开启减少动态效果，波浪放大已暂停。", "Dock zoom is paused while Reduce Motion is on.")}</p>}
    {editing && <IslandShortcutEditor key={editing === "new" ? "new" : editing.id}
      initial={editing === "new" ? undefined : editing} workflows={workflows} items={items}
      onClose={() => setEditing(null)}
      onSave={item => {
        if (!item.action && items.some(old => old.kind === item.kind && old.id !== item.id)) {
          return t("该工具已在快捷栏中，请选择其他工具。", "This tool is already on the bar. Choose another.");
        }
        if (editing !== "new" && !items.some(old => old.id === editing.id)) {
          return t("此快捷项已被移除，请重新添加。", "This shortcut was removed. Add it again.");
        }
        const next = editing === "new" ? [...items, item] : items.map(old => old.id === editing.id ? item : old);
        if (!update({ items: next })) return saveError;
        setEditing(null);
      }} />}
    {dialog}
  </div>;
}
