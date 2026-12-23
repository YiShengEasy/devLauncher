import { invoke } from "@tauri-apps/api/core";
import { Check, Send, Smartphone, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "../components/ui/controls";
import { t } from "../i18n";
import { isMacPlatform } from "../platform/shortcuts";
import "./sendToPhone.css";

type Delivery = {
  fileId: number;
  ref: string;
  status: "waiting" | "transferring" | "sent" | "received" | "revoked" | "expired";
  expires: number;
  sent: number;
  size: number;
};
export type PhoneTarget = { id: string; name: string; lastSeen?: number | null; delivery?: Delivery | null };
type Targets = { running: boolean; supported: boolean; receipts: boolean; devices: PhoneTarget[] };

export function getPhoneTargets() {
  return invoke<Targets>("codex_remote_control", { request: { action: "dropTargets" } });
}
export function sendToPhone(fileId: number, id: string) {
  return invoke<void>("codex_remote_control", { request: { action: "dropFile", fileId, id } });
}
export function cancelPhoneDrop(id: string, reference: string) {
  return invoke<void>("codex_remote_control", { request: { action: "cancelDrop", id, reference } });
}
export function phoneLastSeen(lastSeen?: number | null) {
  if (!lastSeen) return t("暂无连接记录", "No recent activity");
  const minutes = Math.floor((Date.now() - lastSeen) / 60000);
  if (minutes < 1) return t("刚刚在线", "Active just now");
  if (minutes < 60) return t(minutes + " 分钟前在线", "Active " + minutes + "m ago");
  return t("上次在线 ", "Last seen ") + new Date(lastSeen).toLocaleString(undefined, {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit"
  });
}
export function phoneDeliveryStatus(d: Delivery) {
  if (d.expires <= Date.now() && !["revoked", "received"].includes(d.status)) return t("已过期", "Expired");
  switch (d.status) {
    case "waiting": return t("待接收", "Pending");
    case "transferring": return t("已发送 ", "Sent ") + Math.floor(d.sent / Math.max(1, d.size) * 100) + "%";
    case "sent": return t("等待手机回执", "Awaiting receipt");
    case "received": return t("手机已接收", "Received on phone");
    case "revoked": return t("已撤回", "Withdrawn");
    case "expired": return t("已过期", "Expired");
  }
}
function current(d?: Delivery | null) {
  return !!d && ["waiting", "transferring", "sent"].includes(d.status) && d.expires > Date.now();
}

export function PhonePicker({ fileId, close }: { fileId: number; close: () => void }) {
  const [targets, setTargets] = useState<Targets>();
  const [notice, report] = useState("");
  const [busy, lock] = useState(false);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    if (busy) return;
    let disposed = false, loading = false, timer: number;
    async function load() {
      if (document.hidden || loading || disposed) return;
      loading = true;
      clearTimeout(timer);
      try {
        const data = await getPhoneTargets();
        if (disposed) return;
        setTargets(data);
        if (!data.supported || !data.running) return;
        const pending = data.devices.some(d => current(d.delivery));
        timer = window.setTimeout(load, pending ? 1500 : 8000);
      } catch {
        if (!disposed) report(t("暂时无法读取设备，请重新打开。", "Reopen to check devices."));
      } finally { loading = false; }
    }
    void load();
    document.addEventListener("visibilitychange", load);
    return () => {
      disposed = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", load);
    };
  }, [busy, revision]);

  async function act(device: PhoneTarget, withdraw?: Delivery) {
    if (busy) return;
    lock(true);
    report("");
    try {
      if (withdraw) await cancelPhoneDrop(device.id, withdraw.ref);
      else await sendToPhone(fileId, device.id);
      if (!targets?.receipts) report(t("请在手机上刷新并接收。旧服务不支持回执和撤回。",
        "Refresh on your phone to receive. This service lacks receipts and withdrawal."));
    } catch {
      report(withdraw ? t("投递已变化，请检查状态。", "Delivery changed. Check its status.") :
        t("发送未确认，请检查配对并选择 512 MB 以内的非敏感文件。", "Check pairing and choose a non-sensitive file up to 512 MB."));
    } finally {
      refresh(v => v + 1);
      lock(false);
    }
  }
  const hint = !targets ? t("读取设备…", "Checking devices…") :
    !targets.running ? t("请先开启手机远程并配对。", "Enable phone access and pair a phone.") :
    !targets.supported ? t("请在手机远程设置中更新后台服务。", "Update the service in phone settings.") :
    !targets.devices.length ? t("请配对不限制项目的个人设备。", "Pair a personal device with access to all projects.") :
    !targets.receipts ? t("旧服务 · 10 分钟有效，无法查看回执或撤回", "Legacy · 10 min, no receipts or withdrawal") :
    t("仅此文件 · 10 分钟有效", "This file only · 10 min");
  return <section className="phone-picker" aria-label={t("发送到手机", "Send to phone")} aria-busy={busy}>
    <div className="phone-heading">
      <strong>{t("发送到手机", "Send to phone")}</strong>
      <span role="status">{notice || hint}</span>
      <Button variant="ghost" density="compact" aria-label={t("关闭", "Close")} onClick={close}><X size={14}/></Button>
    </div>
    {targets?.supported && targets.running && <div className="phone-list">
      {targets.devices.map(d => {
        const delivery = d.delivery;
        const same = delivery?.fileId === fileId;
        const active = current(delivery);
        const withdraw = same && active ? delivery : undefined;
        const status = same ? phoneDeliveryStatus(delivery) : "";
        const title = d.name + (d.name.endsWith(d.id.slice(0, 5)) ? "" : " · " + d.id.slice(0, 6));
        return <div className="phone-target" key={d.id}>
          {same && delivery.status === "received" ? <Check className="phone-received" size={17}/> : <Smartphone size={17}/>}
          <div>
            <b>{title}</b>
            {targets.receipts && <small>{phoneLastSeen(d.lastSeen)}</small>}
            {status && <span role="status">{status}</span>}
          </div>
          <Button density="compact" disabled={busy} variant={withdraw ? "secondary" : "ghost"}
            onClick={() => void act(d, withdraw)}>
            {!withdraw && <Send size={13}/>}
            {withdraw ? withdraw.status === "sent" ? t("停止分享", "Stop sharing") : t("撤回", "Withdraw") : active ? t("替换投递", "Replace") : same ? t("再发", "Resend") : t("发送", "Send")}
          </Button>
        </div>;
      })}
    </div>}
  </section>;
}

type Props = { fileId: number; className?: string; compact?: boolean; onOpenChange?: (open: boolean) => void };

export function SendToPhone({ fileId, className, compact, onOpenChange }: Props) {
  const [anchor, setAnchor] = useState<DOMRect>();
  const panel = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!anchor || !panel.current) return;
    const dialog = panel.current;
    dialog.showModal();
    return () => dialog.close();
  }, [anchor]);
  if (!isMacPlatform()) return null;
  const label = t("发送到手机", "Send to phone");
  function close() {
    onOpenChange?.(false);
    setAnchor(undefined);
  }
  const above = anchor && anchor.top > window.innerHeight / 2;
  return <>
    <Button density="compact" type="button" className={className} title={label} aria-label={label}
      aria-haspopup="dialog" aria-expanded={!!anchor}
      onMouseDown={e => { e.stopPropagation(); e.preventDefault(); }}
      onClick={e => {
        e.stopPropagation();
        onOpenChange?.(true);
        setAnchor(e.currentTarget.getBoundingClientRect());
      }}><Smartphone size={15}/></Button>
    {anchor && createPortal(<dialog className="phone-popover" ref={panel} aria-label={label} data-compact={compact}
      style={{left: Math.max(6, Math.min(anchor.right - 320, window.innerWidth - 326)),
        maxHeight: (above ? anchor.top : window.innerHeight - anchor.bottom) - 12,
        ...(above ? {bottom: window.innerHeight - anchor.top + 5} : {top: anchor.bottom + 5})}}
      onCancel={e => { e.preventDefault(); close(); }}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.preventDefault(); close(); }
      }}
      onMouseDown={e => e.stopPropagation()} onClick={e => {
        e.stopPropagation();
        if (e.target === e.currentTarget) close();
      }}>
      <PhonePicker fileId={fileId} close={close}/>
    </dialog>, document.body)}
  </>;
}
