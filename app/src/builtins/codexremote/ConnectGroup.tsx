import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { QRCodeSVG } from "qrcode.react";
import { ArrowDownLeft, ArrowUpRight, Copy, ExternalLink, Monitor, Star } from "lucide-react";
import { t } from "@/i18n";
import { Button, Input } from "@/components/ui/controls";
import { useConfirmDialog } from "@/components/ConfirmDialog";
import { nativeMessage } from "@/nativeMessage";

type Member = {
  id: string; name: string; owner: boolean; pending: boolean; online: boolean;
  favorite: boolean; localId?: string; lastSeen: number; expiresAt: number;
};
type Purpose = "desktop" | "pair";
type Session = {
  id: string; source: string; target: string; purpose: Purpose;
  approved: boolean; redeemed: boolean; expiresAt: number;
};
export type Group = {
  canLink?: boolean; enabled: boolean; online: boolean; locked?: boolean; id?: string; name?: string; pending?: boolean;
  owner?: boolean; expiresAt?: number; devices?: Member[];
  routes?: { targets: string[]; incoming: Session[]; outgoing: Session[] };
};
type Command =
  | { operation: "join"; name: string; code: string }
  | { operation: "invite" | "leave" | "refresh" }
  | { operation: "approve" | "revoke"; id: string }
  | { operation: "routeRequest"; id: string; purpose: Purpose }
  | { operation: "routeOpen" | "routeApprove" | "routeClose"; id: string }
  | { operation: "favorite"; id: string; on: boolean };
type Props = {
  group: Group; origin: string; now: number;
  send: (command: Command) => Promise<string | undefined>;
};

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
          !["desktop","pair"].includes(session.purpose) || (session.redeemed && !session.approved)) continue;
      const peer = peers.get(incoming ? session.source : session.target);
      if (peer) rows.push({ session, peer, incoming });
    }
  }
  return rows;
}

function phase({ session, incoming }: SessionRow) {
  if (session.redeemed) return t("浏览器已接收", "Opened in browser");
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

export function ConnectGroup({ group, now, origin, send }: Props) {
  const { dialog, confirm } = useConfirmDialog();
  const [targets, setTargets] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState("");
  const [address, setAddress] = useState("");
  useEffect(() => {
    if (!group.online) return;
    let current = true;
    void invoke<Record<string, string>>("desktop_quick_control", { action: "targets" })
      .then(entries => { if (current) setTargets(entries); }).catch(() => {});
    return () => { current = false; };
  }, [group.id, group.online]);
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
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
  const invite = group.owner && invitation && invitation.until > now ? invitation : undefined;
  const link = invite && inviteLink(origin, invite.code);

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
    try {
      const result = await send(command);
      if (command.operation === "invite") {
        if (!result || !validCode.test(result)) throw Error(t("未收到有效邀请码", "No valid invitation received"));
        setCopied(false);
        setInvitation({ code: result, until, known: members.map(d => d.id) });
      }
      if (command.operation === "join") setCode("");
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
      title: pairing ? t("允许对方配对浏览器？", "Allow browser pairing?") : t("允许这次桌面连接？", "Allow this desktop connection?"),
      tone: "primary", confirmLabel: t("允许本次", "Allow once"),
      message: peer.name + " · " + peer.id + "\n" + (pairing
        ? t("请先核对来源设备 ID。在「我的设备」生成可操作全部项目的普通个人配对码。游客码、只读码和随时远控码不可用。仍需单独授予远控权限。",
          "Verify the source device ID. Under My devices, create a regular personal code with full project control. Guest, read-only and anytime codes cannot be used. Desktop access is granted separately.")
        : t("请核对来源设备 ID。已配对且有远控权限的浏览器可查看屏幕并操作键鼠。仅允许本次连接。", "Verify the source device ID. A paired browser with desktop access can view the screen and control the mouse and keyboard for this session.")),
    })) return;
    if (!sessions.current.some(r => r.incoming && r.peer.online && !r.session.approved &&
        r.session.id === session.id && r.session.source === session.source && r.session.target === session.target &&
        r.session.purpose === session.purpose && r.session.expiresAt > Date.now())) {
      setError(t("请求已变化或过期，请重新确认。", "Request changed or expired. Review the current request."));
      return;
    }
    await perform({ operation: "routeApprove", id: session.id });
  }
  async function saveTarget(id: string, target: string) {
    setBusy(true);
    setError("");
    try {
      setTargets(await invoke<Record<string, string>>("desktop_quick_control", { action: "setTarget", id, target }));
      setEditing("");
    } catch {
      setError(t("请核对设备状态，输入另一台电脑的 HTTPS 根地址，不含配对码。", "Check membership and enter the other Mac’s HTTPS origin without a pairing code."));
    } finally { setBusy(false); }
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
  async function leave() {
    if (await confirm({
      title: group.owner ? t("解散设备组？", "Disband group?") : t("退出设备组？", "Leave group?"),
      tone: "danger", message: group.owner
        ? t("所有成员将失去组内访问权限，重新建组需要新的初始化码。", "All members lose group access. Starting over requires a new bootstrap code.")
        : t("本机将退出设备组，再次加入需要新的邀请。", "This Mac will leave the group. A new invitation is required to rejoin."),
    })) await perform({ operation: "leave" });
  }

  return <section className="cr-group">
    <div className="cr-row">
      <strong>{t("我的设备组", "My device group")}</strong>
      {group.enabled && <small className={connected ? "cr-ok" : ""} role="status">{group.pending
        ? t("等待组主批准", "Awaiting approval") : connected
        ? t("目录在线", "Directory online") : t("目录离线", "Directory offline")}</small>}
    </div>
    {group.locked ? <p role="alert">{t("请解锁登录钥匙串并重启后台服务。", "Unlock your login keychain and restart the background service.")}</p>
    : !group.enabled ? <details>
      <summary>{t("使用邀请码加入 DevLauncher Connect", "Join DevLauncher Connect with an invitation")}</summary>
      <p>{t("输入组主提供的 5 分钟单次邀请码。首台 Mac 请使用服务器初始化码。组内设备可查看名称与在线状态。",
        "Enter a five-minute single-use invitation or the server bootstrap code for the first Mac. Members can see names and presence.")}</p>
      <div className="cr-row">
        <Input placeholder={t("本机名称", "Mac name")} aria-label={t("本机名称", "Mac name")} maxLength={64}
          autoComplete="off" value={name} onChange={e => setName(e.target.value)} />
        <Input type="password" placeholder={t("22 位邀请码", "22-character invite")} aria-label={t("邀请码", "Invitation")}
          autoComplete="off" value={code} onChange={e => setCode(e.target.value.trim())} />
        <Button disabled={busy || !name.trim() || !validCode.test(code)}
          onClick={() => void perform({ operation: "join", name: name.trim(), code })}>{t("加入", "Join")}</Button>
      </div>
    </details> : <>
      {group.routes && connected && <p>{t("已配对的浏览器可直接请求桌面。首次使用请先配对，并在目标电脑「我的设备」中允许远控。",
        "Request the desktop directly from a paired browser. On first use, pair the browser and grant desktop access under My devices on the target Mac.")}</p>}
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
              <b>{peer.name}</b> · {pair ? t("浏览器配对", "Browser pairing") : t("远程桌面", "Remote desktop")}
              <small>{peer.id}</small>
              <small>{phase(row)} · {t(`剩余 ${remaining} 秒`, `${remaining}s left`)}</small>
              {pair && incoming && session.approved && <small>{t("在「我的设备」生成可操作全部项目的普通个人配对码。",
                "Create a regular personal code with full project control under My devices.")}</small>}
            </div>
            {incoming && !session.approved && <Button disabled={busy || !peer.online} variant="primary"
              onClick={() => void approveSession(row)}>{t("确认请求", "Review request")}</Button>}
            {!incoming && session.approved && !session.redeemed && <Button disabled={busy || launching || !peer.online || !destinations.has(peer.id)}
              variant="primary" onClick={() => void perform({ operation: "routeOpen", id: session.id })}>
              <ExternalLink size={14} aria-hidden />{launching ? t("正在打开…", "Opening…") : pair ? t("打开配对页", "Open pairing") : t("打开桌面", "Open desktop")}</Button>}
            <Button disabled={busy} variant={session.redeemed ? "danger" : "ghost"}
              onClick={() => void perform({ operation: "routeClose", id: session.id })}>
              {session.approved ? t("结束会话", "End session") : incoming ? t("拒绝", "Decline") : t("取消请求", "Cancel request")}</Button>
          </div>;
        })}
      </div>}
      <small>{group.name} · {group.id}{group.expiresAt ? " · " + t("到期 ", "Expires ") + new Date(group.expiresAt).toLocaleString(t("zh-CN", "en-US")) : ""}</small>
      <div className="cr-row">
        {group.owner && <Button disabled={!connected || busy} onClick={() => void perform({ operation: "invite" })}>
          {invite ? t("更换邀请码", "Replace invite") : t("邀请设备", "Invite device")}</Button>}
        <Button disabled={busy} onClick={() => void perform({ operation: "refresh" })}>{t("刷新", "Refresh")}</Button>
        <Button variant="ghost" disabled={busy} onClick={() => void leave()}>{group.owner
          ? t("解散设备组", "Disband group") : t("退组", "Leave group")}</Button>
      </div>
      {invite && <div className="cr-row">
        {link && <QRCodeSVG value={link} size={132} marginSize={4} />}
        <div>
          <p>{t("已配对手机扫码，或在其他设备输入。限用一次，剩余 ", "Scan on a paired phone or enter on another device. Single use, ")}
            {Math.ceil((invite.until - now) / 1000)} {t("秒", "s left")}</p>
          <code>{invite.code}</code>
          <Button density="compact" disabled={busy} onClick={() => void navigator.clipboard.writeText(invite.code)
            .then(() => setCopied(true), () => setError(t("请手动复制", "Copy manually")))}>
            <Copy size={14} />{copied ? t("已复制", "Copied") : t("复制邀请码", "Copy invite")}</Button>
          <Button variant="ghost" density="compact" onClick={() => setInvitation(undefined)}>{t("隐藏", "Hide")}</Button>
        </div>
      </div>}
      {members.map(d => {
        const direct = connected && !!group.id && !d.pending && !d.localId && d.online && destinations.has(d.id);
        const outgoing = rows.filter(row => !row.incoming && row.peer.id === d.id);
        return <div key={d.id} className="cr-row cr-group-member">
        <div>
          <b>{d.name}</b> · {d.owner && t("组主 · ", "Owner · ")}
          <span className={connected && !d.pending && d.online ? "cr-ok" : ""}>{d.pending ? t("待审批", "Pending")
            : !connected ? t("状态未知", "Unknown") : d.online ? t("在线", "Online") : t("离线", "Offline")}</span>
          <small>{d.id}{d.localId && " · " + t("本机配对 ", "Local pairing ") + d.localId.slice(0, 6)}</small>
        </div>
        {direct && <>
          <Button variant="primary" disabled={busy || outgoing.some(row => row.session.purpose === "desktop")}
            aria-label={t("请求桌面", "Request desktop") + " · " + d.name + " · " + d.id}
            onClick={() => void perform({ operation: "routeRequest", id: d.id, purpose: "desktop" })}>
            <Monitor size={15} aria-hidden />{t("请求桌面", "Request desktop")}</Button>
          <Button disabled={busy || outgoing.some(row => row.session.purpose === "pair")}
            aria-label={t("配对浏览器", "Pair browser") + " · " + d.name + " · " + d.id}
            onClick={() => void perform({ operation: "routeRequest", id: d.id, purpose: "pair" })}>
            {t("配对浏览器", "Pair browser")}</Button>
        </>}
        {!d.pending && !d.localId && (editing === d.id ? <div className="cr-row">
          <Input type="url" value={address} autoComplete="off" placeholder="https://…"
            aria-label={t("目标电脑地址", "Computer address")} onChange={e => setAddress(e.target.value.trim())} />
          <small>{t("只保存在这台 Mac，灵动岛可快捷打开。首次连接需单独配对。", "Saved on this Mac for quick access from the island. Pair separately on first use.")}</small>
          <Button disabled={busy || !address} onClick={() => void saveTarget(d.id,address)}>{t("保存","Save")}</Button>
          {targets[d.id] && <Button disabled={busy} onClick={() => void saveTarget(d.id,"")}>{t("移除地址","Remove address")}</Button>}
          <Button variant="ghost" onClick={() => setEditing("")}>{t("取消","Cancel")}</Button>
        </div> : <>
          {targets[d.id] && <Button variant="ghost" title={targets[d.id]} disabled={busy || !d.online || !connected}
            onClick={() => void openUrl(targets[d.id]).catch(() => setError(t("无法打开浏览器","Could not open browser")))}>{t("打开备用地址","Open backup URL")}</Button>}
          <Button variant="ghost" disabled={!connected || busy} onClick={() => {setAddress(targets[d.id] ?? ""); setEditing(d.id);}}>
            {targets[d.id] ? t("编辑地址","Edit address") : group.routes ? t("设置备用地址","Set backup URL") : t("添加电脑地址","Add Mac address")}</Button>
        </>)}
        {d.pending ? group.owner && <Button disabled={!connected || busy} onClick={() => void decide(d, true)}>
          {t("批准", "Approve")}</Button> :
          <Button variant="ghost" aria-label={t("收藏", "Favorite") + " " + d.name} aria-pressed={d.favorite} disabled={!connected || busy}
            onClick={() => void perform({ operation: "favorite", id: d.id, on: !d.favorite })}>
            <Star size={16} fill={d.favorite ? "currentColor" : "none"} /></Button>}
        {group.owner && !d.owner && <Button variant="ghost" disabled={!connected || busy}
          onClick={() => void decide(d, false)}>{d.pending ? t("拒绝", "Reject") : t("移除", "Remove")}</Button>}
      </div>;
      })}
      {group.canLink && <p>{t("已配对的手机可在「我的设备」中选择对应设备，点击「批准入组」。", "Select a paired phone in My devices and choose Approve membership.")}</p>}
    </>}
    {error && <p role="alert" className="cr-error">{error}</p>}
    {dialog}
  </section>;
}
