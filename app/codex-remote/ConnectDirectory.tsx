import { useEffect, useRef, useState } from "react";
import { Button, Input } from "antd";
import { ArrowUpRight, Monitor, Smartphone, Star, RefreshCw } from "lucide-react";
import { api, issue } from "./api";
import { t } from "./locale";
import { invitation, targetOrigin, type Directory, type Peer } from "./connect-directory";

function Shortcut({ peer, identity }: { peer: Peer; identity: string }) {
  const key = "devlauncher.connect.target." + identity + "." + peer.id;
  const [saved, setSaved] = useState(() => {
    try { return targetOrigin(localStorage.getItem(key) || "", location.origin); }
    catch { return ""; }
  });
  const [editing, edit] = useState(false);
  const [value, setValue] = useState(saved);
  const [error, setError] = useState(false);
  const origin = targetOrigin(value, location.origin);
  function save(next: string) {
    if (next && !confirm(t(`请核对这台电脑的 HTTPS 地址。确认后可在此浏览器快捷打开。\n${next}`,
      `Verify this computer’s HTTPS address before saving it in this browser.\n${next}`))) return;
    try {
      if (next) localStorage.setItem(key, next);
      else localStorage.removeItem(key);
      setSaved(next);
      edit(false);
    } catch { setError(true); }
  }
  return editing ? <div className="cd-edit">
    <Input type="url" autoComplete="off" value={value} autoCapitalize="off" spellCheck={false}
      aria-label={t("目标电脑的 HTTPS 地址", "Computer HTTPS address")} placeholder="https://…"
      onChange={e => setValue(e.target.value)} />
    <small>{t("只填电脑的 HTTPS 根地址，不含配对码。首次访问需单独配对。", "Use only the Mac’s HTTPS origin. Pair separately on first visit.")}</small>
    {error && <small role="alert">{t("无法保存，请允许本地存储。", "Allow local storage to save.")}</small>}
    <div className="cd-line">
      <Button onClick={() => edit(false)}>{t("取消", "Cancel")}</Button>
      {saved && <Button danger onClick={() => save("")}>{t("移除", "Remove")}</Button>}
      <Button type="primary" disabled={!origin} onClick={() => save(origin)}>{t("保存", "Save")}</Button>
    </div>
  </div> : <div className="cd-line">
    {saved && <a href={saved} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{saved}<ArrowUpRight size={16} /></a>}
    <Button type="link" onClick={() => { setValue(saved); setError(false); edit(true); }}>
      {saved ? t("编辑", "Edit") : t("添加电脑地址", "Add computer address")}
    </Button>
  </div>;
}

type Action = { operation: "approveDesktop" | "declineDesktop"; id: string; source: string; target: string; purpose: "desktop" | "pair" } |
  { operation: "approveMember"; id: string } | { operation: "join"; code: string; password?: string; name: string } | { operation: "leave" } |
  { operation: "favorite"; id: string; on: boolean };

export function ConnectDirectory({ identity, scanned }: { identity: string; scanned: string }) {
  const [state, update] = useState<Directory>();
  const [name, rename] = useState(t("我的手机", "My phone"));
  const [code, setCode] = useState(scanned);
  const [password, setPassword] = useState("");
  const long = /^(?:[A-Z2-7]{12}|[A-Z2-7]{4}(?:-[A-Z2-7]{4}){2})$/i.test(code);
  const [problem, report] = useState("");
  const [busy, setBusy] = useState(false);
  const active = useRef(0);
  const connected = useRef(false);
  useEffect(() => { setCode(scanned); }, [scanned]);

  async function sync(action?: Action, silent = false) {
    const request = ++active.current;
    if (!silent) { setBusy(true); report(""); }
    try {
      const data = await api<Directory>("connect", action, identity);
      if (request !== active.current) return;
      update(data);
      if (data.id) { setCode(""); setPassword(""); }
      const approved = !!(data.enabled && data.id && data.online && !data.pending);
      if (approved !== connected.current) window.dispatchEvent(new Event("online"));
      connected.current = approved;
      if (silent) report("");
    } catch (error) {
      if (request === active.current) report(issue(error));
    } finally {
      if (request === active.current && !silent) setBusy(false);
    }
  }
  useEffect(() => {
    void sync();
    return () => { ++active.current; };
  }, [identity]);
  useEffect(() => {
    if (busy || (!state?.id && !state?.canLink)) return;
    let disposed = false;
    let timer: number;
    async function poll() {
      if (!document.hidden) await sync(undefined, true);
      if (!disposed) schedule();
    }
    function schedule() { timer = window.setTimeout(poll, state?.pending || !state?.id || state.requests || state.desktopRequests ? 5000 : 15000); }
    schedule();
    return () => { disposed = true; clearTimeout(timer); };
  }, [busy, state?.id, state?.pending, state?.canLink, !!state?.requests, !!state?.desktopRequests]);

  if (state && !state.enabled && !state.id && !scanned && !problem) return null;
  const pending = state?.pending;
  const approved = !!state?.id && state.online && !pending;
  return <>
    <h2>{t("我的设备", "My devices")}</h2>
    <section className="cd-panel group">
      <div className="cd-line">
        <strong>{t("设备组", "Device group")}</strong>
        <Button type="text" loading={busy} icon={<RefreshCw size={17} />}
          aria-label={t("刷新设备", "Refresh devices")} onClick={() => void sync()} />
      </div>
      {problem && <small role="alert">{problem}</small>}
      {state && !state.enabled && !state.id && <small>{t("请先在 Mac 上启用 Connect。", "Enable Connect on your Mac first.")}</small>}
      {state?.canLink && !state.id && !scanned && <>
        <div className="cd-line">
          <strong>{t("已配对 · 本机编号", "Paired · Device ID")}</strong>
          <code>{identity.slice(0, 6)}</code>
        </div>
        <small>{t("在 Mac 的「远程办公 → 我的设备」核对编号，点「批准入组」。随后自动优先直连，无需再扫码。",
          "Match this ID under Remote Office → My devices on your Mac and select Approve membership. Direct connections will be preferred automatically.")}</small>
      </>}
      {state?.enabled && !state.id && <>
        <small>{t("输入本组长期加入码和密码，或使用一次性邀请。桌面和文件权限需单独授权。", "Use a group code and password or a one-time invitation. Desktop and file access require separate approval.")}</small>
        <Input aria-label={t("本机名称", "This device’s name")} value={name} maxLength={64}
          onChange={e => rename(e.target.value)} disabled={busy} />
        <Input placeholder={t("长期加入码或邀请码", "Group code or invite")}
          value={code} autoCapitalize="off" autoCorrect="off" autoComplete="off" spellCheck={false}
          aria-label={t("设备组邀请码", "Group invitation")} onChange={e => setCode(e.target.value.trim())} disabled={busy} />
        {long && <Input type="password" autoComplete="off" disabled={busy} value={password}
          aria-label={t("入组密码", "Group password")} placeholder={t("入组密码", "Group password")}
          onChange={e => setPassword(e.target.value)} />}
        <Button block type="primary" disabled={!name.trim() || !(invitation(code) || long && [...password].length >= 8 && [...password].length <= 128) || busy}
          onClick={() => void sync({ operation: "join", code, name: name.trim(), ...(long ? { password } : {}) })}>{t("申请加入", "Request to join")}</Button>
      </>}
      {state?.id && <>
        {!approved && <small role="status">{pending ? t("请在组主 Mac 核对设备 ID 并批准。", "Match the ID and approve on the owner Mac.") :
          t("设备目录暂时离线", "Directory offline")}</small>}
        {pending && <code>{state.id}</code>}
        {approved && state.desktopRequests?.map(({ id, name, source, target, purpose, code, expiresAt }) => {
          const check = id.slice(-6);
          const title = purpose === "pair" ? t("配对并远控", "Pair and control") : t("远程控制", "Remote control");
          return <div className="cd-peer" key={id}>
            <strong>{title} · <bdi>{name}</bdi> → <bdi>{state.devices?.find(d => d.id === target)?.name ?? target}</bdi></strong>
            <code>{source}</code>
            {code ? <>
              <small>{t("在发起设备输入一次性配对码，再点远程控制", "Enter this one-time code on the requesting device, then select Remote control")}</small>
              <code>{code}</code>
              <small>{t("有效至 ", "Valid until ")}{new Date(expiresAt).toLocaleTimeString()}</small>
            </> : <>
              <small>{t("核对请求编号", "Match the request ID")} · <bdi>{check}</bdi></small>
              <div className="cd-line">
                <Button danger disabled={busy} onClick={() => void sync({operation:"declineDesktop", id, source, target, purpose})}>{t("拒绝", "Decline")}</Button>
                <Button type="primary" disabled={busy} onClick={() => {
                  if (confirm(title + " · " + check + "\n" + source + "\n" + t("核对设备及请求编号。允许此设备在 15 分钟内控制这台 Mac，不新增文件或 Codex 权限。", "Verify the device and request IDs. Allow control of this Mac for 15 minutes. Grants no additional file or Codex access.")))
                    void sync({operation:"approveDesktop", id, source, target, purpose});
                }}>{t("允许 15 分钟", "Allow 15 minutes")}</Button>
              </div>
            </>}
          </div>;
        })}
        {approved && state.requests?.map(request => <div className="cd-peer" key={request.id}>
          <strong>{t("申请加入设备组", "Membership request")} · <bdi>{request.name}</bdi></strong>
          <code>{request.id}</code>
          <Button disabled={busy} onClick={() => {
            if (confirm(t("请核对新设备完整编号。批准后可查看设备列表，远控和文件仍需单独授权。", "Verify the full ID. Membership shares the device list only.") + "\n" + request.id))
              void sync({operation:"approveMember", id:request.id});
          }}>{t("批准入组", "Approve membership")}</Button>
        </div>)}
        {approved && state.devices?.slice().sort((a, b) => Number(b.favorite) - Number(a.favorite)).map(peer => {
          const me = peer.id === state.id;
          const host = peer.id === state.hostId;
          const Icon = me ? Smartphone : Monitor;
          return <div className="cd-peer" key={peer.id}>
            <div className="cd-line">
              <Icon size={18} />
              <div>
                <strong><bdi>{peer.name}</bdi></strong>
                <small>{me ? t("本机", "This device") : host ? t("当前电脑", "Current Mac") :
                  peer.owner ? t("组主", "Owner") : t("成员", "Member")} · {peer.id.slice(0, 6)}</small>
              </div>
              <small data-online={peer.online}>{peer.online ? t("在线", "Online") : t("离线", "Offline")}</small>
              {!me && <Button type="text" disabled={busy} aria-pressed={peer.favorite}
                aria-label={t("收藏", "Favorite") + " " + peer.name} icon={<Star size={18} fill={peer.favorite ? "currentColor" : "none"} />}
                onClick={() => void sync({ operation: "favorite", id: peer.id, on: !peer.favorite })} />}
            </div>
            {!me && !host && <Shortcut peer={peer} identity={identity} />}
          </div>;
        })}
        <Button block danger type="text" disabled={busy} onClick={() => {
          if (confirm(t("离开设备组？当前电脑配对将保留。", "Leave the group and keep your current Mac pairing?"))) void sync({ operation: "leave" });
        }}>{t("离开设备组", "Leave device group")}</Button>
      </>}
    </section>
  </>;
}
