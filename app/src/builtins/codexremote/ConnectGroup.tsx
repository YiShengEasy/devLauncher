import { useEffect, useMemo, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { ArrowDownLeft, ArrowUpRight, Copy, Monitor, Star } from "lucide-react";
import { t } from "@/i18n";
import { Button, Input, Switch } from "@/components/ui/controls";
import { useConfirmDialog } from "@/components/ConfirmDialog";
import { nativeMessage } from "@/nativeMessage";

type Member = {
  id: string; name: string; owner: boolean; pending: boolean; online: boolean;
  favorite: boolean; approver?: boolean; desktopApprover?: boolean; localId?: string; lastSeen: number; expiresAt: number;
};
type Purpose = "desktop" | "pair" | "files" | "chat";
const officeLabel = (purpose: Purpose) => purpose === "files" ? t("文件库", "File library") : purpose === "chat" ? "Codex" : "";
type Session = {
  id: string; source: string; target: string; purpose: Purpose;
  approved: boolean; redeemed: boolean; expiresAt: number;
};
export type Group = {
  temporary?: boolean; joinEnabled?: boolean; renewable?: boolean; canLink?: boolean; enabled: boolean; online: boolean; locked?: boolean; id?: string; name?: string; pending?: boolean;
  owner?: boolean; expiresAt?: number; devices?: Member[];
  routes?: { officeTargets?: string[]; targets: string[]; incoming: Session[]; outgoing: Session[] };
};
type Command =
  | { operation: "join"; name: string; code: string; password?: string; temporary?: boolean }
  | { operation: "joinSetup" | "joinPassword"; password: string }
  | { operation: "joinShow" | "joinDisable" }
  | { operation: "invite" | "leave" | "refresh" }
  | { operation: "approve" | "revoke"; id: string }
  | { operation: "routeRequest"; id: string; purpose: Purpose }
  | { operation: "routeOpen" | "routeApprove" | "routeClose"; id: string }
  | { operation: "favorite" | "setApprover" | "setDesktopApprover"; id: string; on: boolean };
type Props = {
  compact?: boolean; desktopOnly?: boolean; selectedPeerId?: string;
  group: Group; origin: string; now: number;
  send: (command: Command) => Promise<string | undefined>;
};

const persistentCode = /^(?:[A-Z2-7]{12}|[A-Z2-7]{4}(?:-[A-Z2-7]{4}){2})$/i;
const validCode = /^[a-zA-Z0-9_-]{22}$/;
type SessionRow = { session: Session; peer: Member; incoming: boolean };

// Pairing IDs and member IDs are different namespaces. Route exclusively by
// the authenticated member directory, never a display name or saved address.
export function routeRows(group: Group, now: number): SessionRow[] {
  if (!group.routes || !group.enabled || !group.online || !group.id || group.pending || group.locked ||
      (group.expiresAt != null && group.expiresAt <= now)) return [];
  const peers = new Map(group.devices?.filter(d => d.id !== group.id && !d.pending && !d.localId && d.expiresAt > now)
    .map(d => [d.id, d]));
  const rows: SessionRow[] = [];
  for (const incoming of [true, false]) {
    for (const session of incoming ? group.routes.incoming : group.routes.outgoing) {
      if ((incoming ? session.target : session.source) !== group.id || session.expiresAt <= now ||
          !["desktop","pair","files","chat"].includes(session.purpose) || (session.redeemed && !session.approved)) continue;
      const peer = peers.get(incoming ? session.source : session.target);
      if (peer) rows.push({ session, peer, incoming });
    }
  }
  return rows;
}

function phase({ session, incoming }: SessionRow) {
  if (session.redeemed) return t("已在应用内打开", "Opened in app");
  if (session.approved) return incoming ? t("等待对方打开", "Waiting for peer to open") : t("已获准", "Approved");
  return incoming ? t("等待你确认", "Needs your approval") : t("等待对方确认", "Awaiting approval");
}
export function inviteLink(origin: string, code: string) {
  if (!validCode.test(code)) return;
  try {
    const url = new URL(origin);
    if (url.protocol === "https:") return url.origin + "/#connect=" + code;
  } catch { /* Manual entry remains available. */ }
}

type Request = Pick<Session, "id" | "source" | "target" | "purpose">;

// An approval for another window or a different device must never open a desktop here.
export function approvedHandoff(group: Group, request: Request, now: number) {
  return routeRows(group, now).some(({session, incoming, peer}) =>
    !incoming && peer.online && group.routes?.targets.includes(peer.id) &&
    session.id === request.id && session.source === request.source && session.target === request.target &&
    session.purpose === request.purpose && session.approved && !session.redeemed);
}

export function ConnectGroup({ group, now, origin, send, compact, desktopOnly, selectedPeerId }: Props) {
  const { dialog, confirm } = useConfirmDialog();
  const pending = useRef(new Map<string, Request>());
  const [name, setName] = useState("");
  const [temporary, setTemporary] = useState(false);
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [shown, show] = useState("");
  const long = persistentCode.test(code);
  const passwordValid = [...password].length >= 8 && [...password].length <= 128;
  useEffect(() => { show(""); setPassword(""); }, [group.id, group.owner, group.online]);
  useEffect(() => {
    if (!shown) return;
    const timer = window.setTimeout(() => show(""), 60000);
    return () => window.clearTimeout(timer);
  }, [shown]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [opening, setOpening] = useState<{ id: string; until: number }>();
  const previousRows = useRef<SessionRow[]>([]);
  const [invitation, setInvitation] = useState<{ code: string; until: number; known: string[] }>();
  const [copied, setCopied] = useState(false);
  const connected = group.enabled && group.online && !group.locked && !group.pending &&
    (group.expiresAt == null || group.expiresAt > now);
  const members = (group.devices ?? []).filter(d => d.id !== group.id && d.expiresAt > now);
  const rows = useMemo(() => routeRows(group, now), [group, now]);
  const destinations = new Set(group.routes?.targets);
  const sessions = useRef(rows);
  useEffect(() => {
    sessions.current = rows;
    if (busy) return;
    const ended = previousRows.current.find(({ session }) => !rows.some(r => r.session.id === session.id));
    previousRows.current = rows;
    if (!connected || !group.routes) setNotice("");
    else if (ended) {
      const { session, peer } = ended;
      setNotice(peer.name + " · " + (session.expiresAt <= now ? t("会话已过期", "Session expired")
        : !ended.incoming && !session.approved ? t("请求已被拒绝或取消", "Request declined or canceled")
        : t("会话已结束", "Session ended")));
    }
  }, [rows, group.routes, connected, now, busy]);
  useEffect(() => {
    if (busy) return;
    for (const [id, request] of pending.current) {
      const row = rows.find(r => r.session.id === id);
      if (!row || row.session.redeemed) {
        pending.current.delete(id);
      } else if (approvedHandoff(group, request, Date.now())) {
        pending.current.delete(id);
        void perform({ operation: "routeOpen", id });
        break;
      }
    }
  }, [group, rows, busy]);
  const invite = group.owner && invitation && invitation.until > now ? invitation : undefined;
  const link = !desktopOnly && invite && inviteLink(origin, invite.code);

  useEffect(() => {
    if (invitation && (now >= invitation.until || group.devices?.some(d =>
      d.id !== group.id && !invitation.known.includes(d.id)))) setInvitation(undefined);
  }, [group, invitation, now]);

  async function perform(command: Command) {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    const until = Date.now() + 300_000;
    if (["invite", "join", "leave"].includes(command.operation)) setInvitation(undefined);
    if (command.operation === "routeClose" || command.operation === "routeOpen") pending.current.delete(command.id);
    try {
      const result = await send(command);
      if (command.operation === "routeRequest" && result && group.id) {
        pending.current.set(result, { id: result, source: group.id, target: command.id, purpose: command.purpose });
      }
      if (command.operation === "invite") {
        if (!result || !validCode.test(result)) throw Error(t("未收到有效邀请码", "No valid invitation received"));
        setCopied(false);
        setInvitation({ code: result, until, known: members.map(d => d.id) });
      }
      if (command.operation === "join") { setCode(""); setPassword(""); }
      if (command.operation === "joinSetup" || command.operation === "joinShow") {
        setPassword("");
        if (!result || !persistentCode.test(result)) throw Error(t("未收到长期加入码", "No group code received"));
        show(result);
      }
      if (command.operation === "joinPassword" || command.operation === "joinDisable") {
        setPassword(""); show("");
        setNotice(command.operation === "joinPassword" ? t("入组密码已更新", "Password updated") : t("已停用长期加入码", "Group code disabled"));
      }
      if (command.operation === "routeOpen") setOpening({ id: command.id, until: Date.now() + 5000 });
      if (command.operation === "routeClose") {
        const closed = previousRows.current.find(r => r.session.id === command.id);
        previousRows.current = previousRows.current.filter(r => r.session.id !== command.id);
        setNotice(closed && !closed.session.approved
          ? closed.incoming ? t("已拒绝请求", "Request declined") : t("已取消请求", "Request canceled")
          : t("会话已结束", "Session ended"));
      }
    } catch (e) {
      setError(command.operation === "routeOpen"
        ? t("无法打开会话，请核对请求状态后重试。", "Unable to open the session. Check the request status and try again.")
        : command.operation.startsWith("route")
          ? t("请求未完成，请刷新并确认两台电脑仍在线。", "Request failed. Refresh and check that both computers are online.")
          : e instanceof Error ? e.message : nativeMessage(e));
    }
    finally { setBusy(false); }
  }
  async function approveSession({ session, peer }: SessionRow) {
    const pairing = session.purpose === "pair";
    if (!await confirm({
      title: officeLabel(session.purpose) ? t("允许本次连接？", "Allow this connection?") + " · " + officeLabel(session.purpose) : pairing ? t("允许这台电脑配对？", "Allow computer pairing?") : t("允许这次桌面连接？", "Allow this desktop connection?"),
      tone: "primary", confirmLabel: t("允许本次", "Allow once"),
      message: peer.name + " · " + peer.id + "\n" + (pairing
        ? t("请核对来源设备 ID。确认后在「我的设备」生成配对码，交给对方输入。配对后需单独授权远控。",
          "Verify the device ID. Create a code in My devices for the other computer. Grant remote control separately after pairing.")
        : officeLabel(session.purpose) ? t("请核对设备 ID。此连接仅能使用已单独授权的功能。", "Check the ID. Only previously granted permissions apply.")
        : t("请核对来源设备 ID。已配对且有远控权限的电脑可查看屏幕并操作键鼠。仅允许本次连接。", "Verify the device ID. A paired computer with remote access can view the screen and control the mouse and keyboard for this session.")),
    })) return;
    if (!sessions.current.some(r => r.incoming && r.peer.online && !r.session.approved &&
        r.session.id === session.id && r.session.source === session.source && r.session.target === session.target &&
        r.session.purpose === session.purpose && r.session.expiresAt > Date.now())) {
      setError(t("请求已变化或过期，请重新确认。", "Request changed or expired. Review the current request."));
      return;
    }
    await perform({ operation: "routeApprove", id: session.id });
  }
  async function decide(member: Member, approve: boolean) {
    if (await confirm({
      title: approve ? t("批准加入设备组？", "Approve group membership?") : t("从设备组移除？", "Remove from group?"),
      tone: approve ? "primary" : "danger",
      message: member.name + " · " + member.id + "\n" + (approve
        ? t("请在对方设备核对完整 ID。批准后可查看组内设备和在线状态，桌面及文件仍需单独授权。",
          "Verify the full ID on the other device. Approval shares group names and presence. Desktop and files require separate grants.")
        : t("组内连接将停止。若要取消本机配对，请在「我的设备」单独撤销。", "Group access ends. Revoke local pairing under My devices.")),
    })) await perform({ operation: approve ? "approve" : "revoke", id: member.id });
  }
  async function changeCode(disable: boolean) {
    if (group.joinEnabled && !await confirm({
      title: disable ? t("停用长期加入码？", "Disable group code?") : t("重置长期加入码？", "Reset group code?"),
      tone: "danger",
      message: t("原码将立即失效，已配对设备保持连接。", "The old code will stop working. Existing pairings stay connected."),
    })) return;
    show("");
    await perform(disable ? { operation: "joinDisable" } : { operation: "joinSetup", password });
  }
  async function leave() {
    if (await confirm({
      title: group.owner ? t("解散设备组？", "Disband group?") : t("退出设备组？", "Leave group?"),
      tone: "danger", message: group.owner
        ? t("所有成员将失去组内访问权限，重新建组需要新的初始化码。", "All members lose group access. Starting over requires a new bootstrap code.")
        : t("本机将退出设备组，再次加入需要新的邀请。", "This computer will leave the group. A new invitation is required to rejoin."),
    })) await perform({ operation: "leave" });
  }

  const visibleMembers = compact ? members.filter(d => !d.localId && !d.pending && destinations.has(d.id) &&
    (selectedPeerId === undefined || d.id === selectedPeerId)) : members;
  if (compact && (!connected || (!visibleMembers.length && !rows.length))) return null;
  return <section className="cr-group" data-compact={!!compact}>
    <div className="cr-row">
      <strong>{compact ? t("组内电脑", "Computers") : t("我的设备组", "My device group")}</strong>
      {group.enabled && <small className={connected ? "cr-ok" : ""} role="status">{group.pending
        ? t("等待组主批准", "Awaiting approval") : connected
        ? t("目录在线", "Directory online") : t("目录离线", "Directory offline")}</small>}
    </div>
    {group.locked ? <p role="alert">{t("请解锁登录钥匙串并重启后台服务。", "Unlock your login keychain and restart the background service.")}</p>
    : !group.enabled ? <details>
      <summary>{t("加入设备组 · 长期加入码或邀请码", "Use a bootstrap code or invitation to join a device group")}</summary>
      <p>{t("输入长期加入码和密码，或使用 5 分钟单次邀请码。首台电脑请使用服务器初始化码。组内设备可查看名称与在线状态。",
        "Enter a five-minute single-use invitation or the server bootstrap code for the first computer. Members can see names and presence.")}</p>
      <div className="cr-row">
        <Input placeholder={t("本机名称", "Computer name")} aria-label={t("本机名称", "Computer name")} maxLength={64}
          autoComplete="off" value={name} onChange={e => setName(e.target.value)} />
        <Input type="password" placeholder={t("长期加入码或邀请码", "Group code or invite")} aria-label={t("邀请码", "Invitation")}
          autoComplete="off" value={code} onChange={e => setCode(e.target.value.trim())} />
        {long && <Input type="password" autoComplete="off" placeholder={t("入组密码", "Group password")}
          aria-label={t("入组密码", "Group password")} value={password} onChange={e => setPassword(e.target.value)} />}
        <Button disabled={busy || !name.trim() || !(validCode.test(code) || long && passwordValid)}
          onClick={() => void perform({ operation: "join", name: name.trim(), code, ...(long ? { password, ...(temporary ? { temporary:true } : {}) } : {}) })}>{t("加入", "Join")}</Button>
      </div>
      {long && <Switch label={t("临时使用 · 退出应用后移除此设备", "Temporary device · remove on app exit")}
        checked={temporary} disabled={busy} onCheckedChange={setTemporary} />}
    </details> : <>
      {group.temporary && <small>{t("临时设备 · 退出应用或离线两分钟后需重新入组", "Temporary · rejoin after app exit or two minutes offline")}</small>}
      {!compact && group.routes && connected && <p>{t("首次连接请点「配对电脑」，在目标电脑的「我的设备」中生成配对码并授权远控。授权有效期内点设备即可连接。",
        "Pair computers first. On the target computer, create a pairing code and grant remote control in My devices. Select the computer to reconnect while authorized.")}</p>}
      {notice && <p role="status">{notice}</p>}
      {!!rows.length && <div className="cr-sessions" aria-label={t("连接请求", "Connection requests")} role="group">
        {rows.map(row => {
          const { session, peer, incoming } = row;
          const Direction = incoming ? ArrowDownLeft : ArrowUpRight;
          const pair = session.purpose === "pair";
          const launching = opening?.id === session.id && opening.until > now;
          const remaining = Math.ceil((session.expiresAt - now) / 1000);
          return <div className="cr-row cr-route" key={session.id}>
            <Direction size={18} aria-label={incoming ? t("接收", "Incoming") : t("发起", "Outgoing")} />
            <div>
              <b>{peer.name}</b> · {pair ? t("电脑配对", "Computer pairing") : officeLabel(session.purpose) || t("远程桌面", "Remote desktop")}
              <small>{peer.id}</small>
              {!incoming && !session.approved && (pair || session.purpose === "desktop") &&
                <small>{t("核对号码", "Verification number")} · <code>{session.id.slice(-6)}</code></small>}
              <small>{phase(row)} · {t(`剩余 ${remaining} 秒`, `${remaining}s left`)}</small>
              {pair && incoming && session.approved && <small>{t("在「我的设备」生成电脑配对码。",
                "Create a computer pairing code under My devices.")}</small>}
            </div>
            {incoming && !session.approved && <Button disabled={busy || !peer.online} variant="primary"
              onClick={() => void approveSession(row)}>{t("确认请求", "Review request")}</Button>}
            {!incoming && session.approved && !session.redeemed && <Button disabled={busy || launching || !peer.online || !destinations.has(peer.id)}
              variant="primary" onClick={() => void perform({ operation: "routeOpen", id: session.id })}>
              <Monitor size={14} aria-hidden />{launching ? t("正在打开…", "Opening…") : pair ? t("打开配对页", "Open pairing") : officeLabel(session.purpose) || t("打开桌面", "Open desktop")}</Button>}
            <Button disabled={busy} variant={session.redeemed ? "danger" : "ghost"}
              onClick={() => void perform({ operation: "routeClose", id: session.id })}>
              {session.approved ? t("结束会话", "End session") : incoming ? t("拒绝", "Decline") : t("取消请求", "Cancel request")}</Button>
          </div>;
        })}
      </div>}
      {!compact && <>
      <small>{group.name} · {group.id}{group.expiresAt ? " · " + (group.renewable ? t("自动续期 · 当前有效至 ", "Auto-renewing until ") : t("到期 ", "Expires ")) + new Date(group.expiresAt).toLocaleString(t("zh-CN", "en-US")) : ""}</small>
      <div className="cr-row">
        {group.owner && <Button disabled={!connected || busy} onClick={() => void perform({ operation: "invite" })}>
          {invite ? t("更换邀请码", "Replace invite") : t("邀请设备", "Invite device")}</Button>}
        <Button disabled={busy} onClick={() => void perform({ operation: "refresh" })}>{t("刷新", "Refresh")}</Button>
        <Button variant="ghost" disabled={busy} onClick={() => void leave()}>{group.owner
          ? t("解散设备组", "Disband group") : t("退组", "Leave group")}</Button>
      </div>
      {group.owner && group.joinEnabled !== undefined && <details onToggle={e => {
        if (!e.currentTarget.open) { show(""); setPassword(""); }
      }}>
        <summary>{t("长期加入码", "Persistent group code")} · {group.joinEnabled ? t("已开启", "On") : t("未开启", "Off")}</summary>
        <p>{t("启用后组主自动续期。新设备用加入码和密码申请入组，仍需审批。", "Enables owner renewal. New devices need a code, password and approval.")}</p>
        {group.joinEnabled && <div className="cr-row">
          {shown ? <><code>{shown}</code>
            <Button onClick={() => void navigator.clipboard.writeText(shown).then(() => setNotice(t("已复制", "Copied")), () => setError(t("请手动复制", "Copy manually")))}>{t("复制", "Copy")}</Button>
            <Button onClick={() => show("")}>{t("隐藏", "Hide")}</Button></> :
            <Button disabled={busy || !connected} onClick={() => void perform({operation:"joinShow"})}>{t("显示加入码", "Show group code")}</Button>}
          <Button variant="ghost" disabled={busy || !connected} onClick={() => void changeCode(true)}>{t("停用", "Disable")}</Button>
        </div>}
        <div className="cr-row">
          <Input type="password" autoComplete="new-password" aria-label={t("新入组密码", "New group password")}
            value={password} onChange={e => setPassword(e.target.value)} placeholder={t("设置密码 · 8–128 位", "Password · 8–128 characters")} />
          {group.joinEnabled && <Button disabled={!connected || busy || !passwordValid}
            onClick={() => void perform({operation:"joinPassword", password})}>{t("更改密码", "Change password")}</Button>}
          <Button disabled={!connected || busy || !passwordValid} onClick={() => void changeCode(false)}>
            {group.joinEnabled ? t("重置加入码", "Reset group code") : t("生成长期加入码", "Generate group code")}</Button>
        </div>
      </details>}
      {invite && <div className="cr-row">
        {link && <QRCodeSVG value={link} size={132} marginSize={4} />}
        <div>
          <p>{t("在另一台设备输入。限用一次，剩余 ", "Enter on another device. Single use, ")}
            {Math.ceil((invite.until - now) / 1000)} {t("秒", "s left")}</p>
          <code>{invite.code}</code>
          <Button density="compact" disabled={busy} onClick={() => void navigator.clipboard.writeText(invite.code)
            .then(() => setCopied(true), () => setError(t("请手动复制", "Copy manually")))}>
            <Copy size={14} />{copied ? t("已复制", "Copied") : t("复制邀请码", "Copy invite")}</Button>
          <Button variant="ghost" density="compact" onClick={() => setInvitation(undefined)}>{t("隐藏", "Hide")}</Button>
        </div>
      </div>}
      </>}
      {visibleMembers.map(d => {
        const direct = connected && !!group.id && !d.pending && !d.localId && d.online && destinations.has(d.id);
        const outgoing = rows.filter(row => !row.incoming && row.peer.id === d.id);
        const request = (purpose: Purpose) => perform({ operation: "routeRequest", id: d.id, purpose });
        const waiting = outgoing.some(row => !row.session.redeemed);
        const identity = <span className="cr-computer-name">
          <b>{d.name}</b> · {d.owner && t("组主 · ", "Owner · ")}
          <span className={connected && !d.pending && d.online ? "cr-ok" : ""}>{d.pending ? t("待审批", "Pending")
            : !connected ? t("状态未知", "Unknown") : d.online ? t("在线", "Online") : t("离线", "Offline")}</span>
          <small>{d.id}{d.localId && " · " + t("本机配对 ", "Local pairing ") + d.localId.slice(0, 6)}</small>
        </span>;
        return <div key={d.id} className="cr-row cr-group-member">
        {direct ? <>
          <Button variant="ghost" className="cr-computer" disabled={busy || waiting}
            aria-label={t("远程控制", "Remote control") + " · " + d.name + " · " + d.id}
            onClick={() => void request("desktop")}>
            <Monitor size={20} aria-hidden />{identity}
            <span className="cr-connect-label">{waiting ? t("连接中…", "Connecting…") : t("远程控制", "Remote control")}</span>
          </Button>
          {group.routes?.officeTargets?.includes(d.id) && (["files","chat"] as const).map(purpose =>
            <Button key={purpose} disabled={busy || waiting} onClick={() => void request(purpose)}
              aria-label={officeLabel(purpose) + " · " + d.name + " · " + d.id}>{officeLabel(purpose)}</Button>)}
          <Button disabled={busy || waiting} aria-label={t("配对电脑", "Pair computer") + " · " + d.name + " · " + d.id}
            onClick={() => void request("pair")}>{t("配对电脑", "Pair computer")}</Button>
        </> : <div>{identity}</div>}
        {!compact && <>
        {d.pending ? group.owner && <Button disabled={!connected || busy} onClick={() => void decide(d, true)}>
          {t("批准", "Approve")}</Button> :
          <Button variant="ghost" aria-label={t("收藏", "Favorite") + " " + d.name} aria-pressed={d.favorite} disabled={!connected || busy}
            onClick={() => void perform({ operation: "favorite", id: d.id, on: !d.favorite })}>
            <Star size={16} fill={d.favorite ? "currentColor" : "none"} /></Button>}
        {group.owner && d.localId && !d.pending && d.approver !== undefined &&
          <Button disabled={!connected || busy} aria-pressed={d.approver} onClick={async () => {
            if (!d.approver && !await confirm({title:t("允许此设备审批入组？", "Allow membership approval?"), tone:"primary",
              message:d.name + " · " + d.id + "\n" + t("仅授予审批入组权限。请确认这是自己的受信任设备。", "Only grant membership approval to a trusted personal device.")})) return;
            await perform({operation:"setApprover", id:d.id, on:!d.approver});
          }}>{d.approver ? t("取消审批权", "Remove approval rights") : t("允许审批入组", "Allow approvals")}</Button>}
        {group.owner && d.localId && !d.pending && d.desktopApprover !== undefined &&
          <Button disabled={!connected || busy} aria-pressed={d.desktopApprover} onClick={async () => {
            if (!d.desktopApprover && !await confirm({title:t("允许审批本机远控？", "Allow remote control approvals?"), tone:"primary",
              message:d.name + " · " + d.id + "\n" + t("此设备可批准组内电脑配对并远控本机 15 分钟。请只选择自己的手机，并保持本机应用运行。", "This device can approve pairing and 15 minutes of control for a group computer. Keep this app running.")})) return;
            await perform({operation:"setDesktopApprover", id:d.id, on:!d.desktopApprover});
          }}>{d.desktopApprover ? t("取消远控审批权", "Remove control approvals") : t("允许审批本机远控", "Allow control approvals")}</Button>}
        {group.owner && !d.owner && <Button variant="ghost" disabled={!connected || busy}
          onClick={() => void decide(d, false)}>{d.pending ? t("拒绝", "Reject") : t("移除", "Remove")}</Button>}
        </>}
      </div>;
      })}
      {!compact && !desktopOnly && group.canLink && <p>{t("已配对的手机可在「我的设备」中选择对应设备，点击「批准入组」。", "Select a paired phone in My devices and choose Approve membership.")}</p>}
    </>}
    {error && <p role="alert" className="cr-error">{error}</p>}
    {dialog}
  </section>;
}
