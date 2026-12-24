import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState, type KeyboardEvent, type ReactNode } from "react";
import { BindToolDialog } from "./BindToolDialog";
import { canBindTool } from "./keyBinding";
import { Keyboard, ArrowUpRight, Copy, Eye, Film, ScanText, FolderSearch, Link, Star, Smartphone, X } from "lucide-react";
import { Modal, Button, isSelectPopupTarget } from "../components/ui/controls";
import { t } from "../i18n";
import { hub } from "../builtins/filehub/api";
import { SmartTextActions } from "./SmartTextActions";
import { isMacPlatform } from "../platform/shortcuts";
import { PhonePicker } from "./SendToPhone";
import { fileOptions } from "./fileOptions";
import type { LauncherActionRecord } from "./actionIndex";

const fileActions = [
  ["preview", Eye, t("快速查看", "Quick Look")],
  ["reveal", FolderSearch, t("定位文件", "Reveal file")],
  ["copy", Copy, t("复制文件", "Copy file")],
  ["path", Link, t("复制路径", "Copy path")],
] as const;

function ClipboardActions({ id }: { id: string }) {
  const [text, setText] = useState<string | null>();
  const [failed, fail] = useState(false);
  useEffect(() => {
    let active = true;
    invoke<string | null>("clipboard_action_text", { id }).then(value => {
      if (active) setText(value);
    }).catch(() => { if (active) fail(true); });
    return () => { active = false; };
  }, [id]);
  return failed ? <span role="alert">{t("无法读取记录", "Entry unavailable")}</span>
    : text ? <SmartTextActions text={text} historyId={id} /> : null;
}

export function ContextActions({ record, dismiss, execute, fileAction, primary, error, busy, refresh, children }: {
  children?: ReactNode;
  refresh?: (message?: string) => void;
  record: LauncherActionRecord; dismiss: () => void; execute: () => void; primary: string;
  fileAction?: (id: number, action: typeof fileActions[number][0]) => void;
  error: string; busy: boolean;
}) {
  const [status, report] = useState("");
  const [binding, bind] = useState(false);
  const [phone, pickPhone] = useState(false);
  const [working, lock] = useState(false);
  useEffect(() => {
    if (binding) return;
    function handleEscape(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing || isSelectPopupTarget(event.target)
        || document.querySelectorAll("dialog[open]").length !== 1) return;
      event.preventDefault();
      event.stopPropagation();
      if (phone) pickPhone(false);
      else dismiss();
    }
    window.addEventListener("keydown", handleEscape, true);
    return () => window.removeEventListener("keydown", handleEscape, true);
  }, [dismiss, phone, binding]);
  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      if (!event.repeat) dismiss();
    }
    if (!(event.target instanceof HTMLButtonElement) || event.target.classList.contains("dl-select") || !["ArrowDown", "ArrowUp"].includes(event.key)) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button:enabled,select:enabled,input:enabled"));
    const index = buttons.indexOf(event.target);
    if (index < 0) return;
    event.preventDefault();
    buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
  }
  const id = record.fileId;
  async function favorite() {
    lock(true);
    try {
      if (id) await hub.update(id, {favorite: !record.favorite});
      else if (record.clipboardId) {
        if (record.favorite) await invoke("remove_favorite", { id: record.clipboardId });
        else await invoke("add_favorite", { entry: { kind: "text", id: record.clipboardId, content: "" }, fromHistory: true });
      }
      dismiss();
      refresh?.();
    } catch { report(t("收藏未更新", "Could not update favorites")); }
    finally { lock(false); }
  }
  const feature = record.builtinFeature;
  if (binding && canBindTool(feature)) return <BindToolDialog feature={feature} dismiss={dismiss}
    onSaved={message => { dismiss(); refresh?.(message); }}/>;
  const url = record.action?.type === "url" ? record.action.target : undefined;
  return <Modal className={"context-actions search-menu" + (id ? " file-menu" : "")} aria-label={t("快捷操作", "Quick actions")} dismiss={dismiss}
    onClick={e => { if (e.target === e.currentTarget) dismiss(); }}>
    <div onKeyDown={keyDown}>
      <div className="context-title">
        <strong>{record.title}</strong>
        {!phone && <Button variant="ghost" onClick={dismiss} aria-label={t("返回搜索", "Back to search")}><X size={15}/></Button>}
      </div>
      {phone && id ? <PhonePicker fileId={id} close={() => pickPhone(false)}/> : <div className="context-buttons">
        <Button autoFocus variant="primary" disabled={busy} onClick={execute}><ArrowUpRight size={15}/>{primary}</Button>
        {canBindTool(feature) && <Button disabled={busy} onClick={() => bind(true)}>
          <Keyboard size={15}/>{record.bindings?.length ? t("管理键位绑定…", "Manage bindings…") : t("绑定到键盘…", "Bind to keyboard…")}
        </Button>}
        {id && fileAction && fileActions.map(([action, Icon, label]) =>
          <Button key={action} disabled={busy} onClick={() => fileAction(id, action)}><Icon size={15}/>{label}</Button>)}
        {(id || record.clipboardId) && <Button disabled={working} onClick={favorite}>
          <Star size={15}/>{record.favorite ? t("取消收藏", "Unfavorite") : t("收藏", "Favorite")}
        </Button>}
        {id && !record.restrictedFile && <>
          {fileOptions({id, name: record.title}).map(option =>
            <Button key={option.id} disabled={working} onClick={() => {
              lock(true);
              report("");
              void option.run().then(result => report(result || t("已完成", "Done"))).catch(e => report(String(e))).finally(() => lock(false));
            }}>{option.id === "copy-image-text" ? <ScanText size={15}/> : option.id === "video-frames" ? <Film size={15}/> : <ArrowUpRight size={15}/>}{option.label}</Button>)}
          {isMacPlatform() && <Button onClick={() => pickPhone(true)}><Smartphone size={15}/>{t("发送到手机","Send to phone")}</Button>}
        </>}
      </div>}
      {children}
      {record.clipboardId && <ClipboardActions id={record.clipboardId}/>}
      {(url || record.copyValue) && <SmartTextActions text={url || record.copyValue!} link={!!url}/>}
      {(status || error) && <div role="status">{status || error}</div>}
    </div>
  </Modal>;
}
