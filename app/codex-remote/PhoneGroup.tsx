import { useEffect, useRef, useState } from "react";
import { Button, Checkbox, Input, Spin } from "antd";
import { Monitor, RefreshCw } from "lucide-react";
import { t } from "./locale";
import { Notice } from "./common";
import { DisplayChoices } from "./Preferences";

export const phonePortal = location.origin === window.devLauncherServer?.origin;
export const phoneHome = "/?group=1";
const routeKey = "dl.phone.route";
const labels = {
  desktop: t("远程控制", "Control"), files: t("文件库", "Files"),
  chat: "Codex", pair: t("配对", "Pair"),
};
type Purpose = keyof typeof labels;
type Row = { id: string; target: string; purpose: Purpose; approved: boolean; redeemed?: boolean; expiresAt: number };
type Group = {
  id: string; pending?: boolean; temporary?: boolean;
  devices?: { id: string; name: string; online: boolean }[];
  targets?: string[]; officeTargets?: string[]; outgoing?: Row[];
};

class ApiError extends Error {
  constructor(public status: number) { super(); }
}

async function send<T>(operation: string, fields = {}): Promise<T> {
  const response = await fetch("/api/group", {
    method: "POST", credentials: "same-origin", redirect: "error", cache: "no-store",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ operation, ...fields }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new ApiError(response.status);
  return response.status === 204 ? undefined as T : await response.json();
}

export function usePhoneHeartbeat(id?: string) {
  useEffect(() => {
    try { if (!phonePortal || !id || sessionStorage.getItem(routeKey) !== id) return; } catch { return; }
    const timer = window.setInterval(() => {
      if (!document.hidden) void send("heartbeat").catch(() => {});
    }, 30000);
    function close() {
      window.clearInterval(timer);
      void fetch("/api/group", { method:"POST", redirect:"error", keepalive:true, headers:{ "Content-Type":"application/json" },
        body:JSON.stringify({ operation:"close", id }) }).catch(() => {});
    }
    window.addEventListener("pagehide", close);
    return () => { window.clearInterval(timer); window.removeEventListener("pagehide", close); };
  }, [id]);
}

export function GroupLink({ paired = false }: { paired?: boolean }) {
  if (!phonePortal) return null;
  return <Button type="link" block href={phoneHome}>{paired ? t("切换到设备组", "Open device group") : t("使用长期加入码加入设备组", "Join with a group code")}</Button>;
}

export function PhoneGroup() {
  const [name, rename] = useState(t("我的手机", "My phone"));
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [temporary, setTemporary] = useState(true);
  const [busy, setBusy] = useState(false);
  const [group, update] = useState<Group | null>();
  const [error, report] = useState("");
  const [waiting, wait] = useState<Row>();
  const serial = useRef(0);

  function fail(e: unknown, joining = false) {
    const status = e instanceof ApiError ? e.status : 0;
    if (status === 401) { update(null); wait(undefined); }
    if (status === 409 && joining) { update(undefined); setCode(""); setPassword(""); return; }
    report(status === 429 ? t("操作频繁，请稍后重试。", "Try again later.") :
      status === 401 ? t("申请或授权已失效，请重新加入。", "Request expired. Please join again.") :
      status === 403 ? (joining ? t("请核对加入码和密码。", "Check the code and password.") :
        t("请求已失效或未授权，请重新申请。", "Request expired or denied. Try again.")) :
        t("设备组暂时不可用，请稍后重试。", "Device group unavailable. Try again."));
  }

  async function refresh() {
    const request = ++serial.current;
    try {
      const state = await send<Group>("status");
      if (request !== serial.current) return;
      update(state);
      if (!waiting) return;
      const row = state.outgoing?.find(r => r.id === waiting.id && r.target === waiting.target && r.purpose === waiting.purpose && !r.redeemed);
      if (!row) { wait(undefined); report(t("请求被拒绝或已过期。", "Request declined or expired.")); return; }
      if (!row.approved || document.hidden || state.id !== group?.id) return;
      const handoff = await send<{ id: string; code: string }>("handoff", { id: row.id });
      if (request !== serial.current) return;
      if (handoff.id !== row.id || !/^[\w-]{43}$/.test(handoff.code) || !/^[\w-]{22}$/.test(row.id) || !/^[\w-]{22}$/.test(row.target))
        throw Error();
      try { sessionStorage.setItem(routeKey, row.id); } catch { /* session-only marker */ }
      const path = row.purpose === "pair" || row.purpose === "desktop" ? "/desktop/" : "/";
      location.assign(path + "#route=" + [row.id, handoff.code, row.target, row.purpose].join("."));
    } catch (e) {
      if (request !== serial.current) return;
      if (group === undefined && e instanceof ApiError && e.status === 401) update(null);
      else fail(e);
    }
  }

  useEffect(() => {
    if (busy || group === null) return;
    let timer: number;
    let stopped = false;
    async function poll() {
      if (!document.hidden) await refresh();
      if (!stopped) timer = window.setTimeout(poll, waiting ? 1600 : group?.pending ? 3500 : 15000);
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) { wait(undefined); void refresh(); }
    }
    window.addEventListener("pageshow", restore);
    void poll();
    return () => { ++serial.current; stopped = true; clearTimeout(timer); window.removeEventListener("pageshow", restore); };
  }, [busy, group?.id, group === null, group?.pending, waiting?.id]);

  async function action(fn: () => Promise<void>, joining = false) {
    if (busy) return;
    ++serial.current;
    setBusy(true); report("");
    try { await fn(); } catch (e) { fail(e, joining); }
    finally { setBusy(false); }
  }
  function join() {
    void action(async () => {
      const state = await send<Group>("join", { code, password, name: name.trim(), temporary });
      setPassword(""); setCode(""); update(state);
    }, true);
  }
  function leave() {
    if (!group || (!group.pending && !confirm(t("退出并移除此设备？", "Leave and remove this device?")))) return;
    void action(async () => {
      await send("leave", { id: group.id });
      wait(undefined); update(null);
    });
  }
  const valid = /^(?:[A-Z2-7]{12}|[A-Z2-7]{4}(?:-[A-Z2-7]{4}){2})$/.test(code) &&
    [...password].length >= 8 && [...password].length <= 128 && !!name.trim();
  const targets = group?.devices?.filter(d => d.id !== group.id);
  return <main className="pair">
    <div className="pair-bar"><div className="brand"><img src="/icon.svg" alt="" width="32" height="32" />{t("远程办公", "Remote Office")}</div>
      <DisplayChoices compact /></div>
    <section className="cd-panel" style={{ width:"100%", maxWidth:500, margin:"auto", paddingBlock:24 }}>
      <div className="cd-line">
        <h1>{group ? t("我的设备组", "My device group") : t("加入设备组", "Join device group")}</h1>
        {group !== null && <Button type="text" icon={<RefreshCw size={18} />} aria-label={t("刷新", "Refresh")} disabled={busy}
          onClick={() => { report(""); void refresh(); }} />}
      </div>
      {error && <Notice text={error} />}
      {group === undefined && !error && <Spin />}
      {group === null && <>
        <label htmlFor="group-code">{t("长期加入码", "Group code")}</label>
        <Input value={code} autoComplete="off" autoCapitalize="characters" spellCheck={false} id="group-code" disabled={busy}
          placeholder="XXXX-XXXX-XXXX" onChange={e => setCode(e.target.value.trim().toUpperCase())} />
        <label htmlFor="group-pass">{t("入组密码", "Group password")}</label>
        <Input id="group-pass" type="password" autoComplete="off" value={password} disabled={busy} onChange={e => setPassword(e.target.value)} />
        <label htmlFor="group-name">{t("设备名称", "Device name")}</label>
        <Input id="group-name" value={name} maxLength={64} disabled={busy} onChange={e => rename(e.target.value)} />
        <Checkbox checked={temporary} disabled={busy} onChange={e => setTemporary(e.target.checked)}>{t("临时使用，退出后移除", "Temporary access")}</Checkbox>
        <small>{temporary ? t("退出或离线两分钟后需要重新加入。", "Rejoin after sign-out or two minutes offline.") :
          t("仅在个人设备上保留登录。", "Stay signed in only on a personal device.")}</small>
        <Button type="primary" loading={busy} disabled={!valid} onClick={join}>{t("申请加入", "Request to join")}</Button>
      </>}
      {group?.pending && <>
        <strong role="status">{t("等待批准入组", "Awaiting approval")}</strong>
        <code>{group.id}</code>
        <small>{t("请组主或授权手机核对完整编号，五分钟内批准。", "Have the owner or a designated phone verify the full ID and approve within five minutes.")}</small>
      </>}
      {group && !group.pending && <>
        <small>{t("首次使用请先配对，桌面、文件和 Codex 需分别授权。", "Pair first. Desktop, files and Codex require separate grants.")}</small>
        {waiting && <div className="cd-line"><strong role="status">{labels[waiting.purpose]} · {t("等待目标电脑确认", "Awaiting approval")} · <code>{waiting.id.slice(-6)}</code></strong>
          <Button disabled={busy} onClick={() => void action(async () => { await send("close", {id:waiting.id}); wait(undefined); })}>{t("取消", "Cancel")}</Button></div>}
        {!targets?.length && <small>{t("组内还没有电脑", "No computers in this group")}</small>}
        {targets?.map(peer => {
          const available = group.targets?.includes(peer.id);
          return <div className="cd-peer" key={peer.id}>
            <div className="cd-line"><Monitor size={19} /><strong><bdi>{peer.name}</bdi></strong>
              <small data-online={!!available}>{available ? t("在线", "Online") : t("不可用", "Unavailable")}</small></div>
            <small>{peer.id.slice(0, 6)}</small>
            <div className="cd-line">{(["desktop","files","chat","pair"] as Purpose[]).map(purpose =>
              (purpose === "chat" || purpose === "files") && !group.officeTargets?.includes(peer.id) ? null :
              <Button key={purpose} type={purpose === "desktop" ? "primary" : "default"} disabled={!available || busy || !!waiting}
                onClick={() => void action(async () => {
                  const row = await send<Row>("request", {id:peer.id,purpose});
                  if (row.target !== peer.id || row.purpose !== purpose) throw Error();
                  wait(row);
                })}>{labels[purpose]}</Button>)}</div>
          </div>;
        })}
      </>}
      {group && <Button danger type="text" disabled={busy} onClick={leave}>{group.pending ? t("取消申请", "Cancel request") : t("退出设备组", "Leave device group")}</Button>}
      <Button block type="link" href="/">{t("返回扫码与配对", "Back to pairing")}</Button>
    </section>
  </main>;
}
