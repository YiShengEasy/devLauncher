import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Check, ChevronLeft, ChevronRight, Copy, ExternalLink, Eye, EyeOff, Keyboard, ShieldCheck, Star, Terminal, X } from "lucide-react";
import { Button } from "@/components/ui/controls";
import { t } from "@/i18n";
import type { CommandCard } from "./commands";
import { useCardStrip } from "./useCardStrip";
import { loadTokens, tokenClock, requestTokenCode, type TokenCard } from "./tokens";
import "./CopyPreview.css";

type Card = CommandCard | TokenCard;
type View = "tokens" | "commands";
type Props = { view: View; close: () => void; open: () => void };


async function load(view: View) {
  if (view === "tokens") return loadTokens();
  const { loadCommands } = await import("./commands");
  return loadCommands();
}

export function CopyPreview({ view, close, open }: Props) {
  const tokens = view === "tokens";
  const title = tokens ? t("令牌", "Tokens") : t("常用命令", "Frequent commands");
  const [rows, setRows] = useState<Card[]>();
  const [failed, setFailed] = useState(false);
  const [version, setVersion] = useState(0);
  const reload = () => setVersion(v => v + 1);

  useEffect(() => {
    let request = 0;
    let disposed = false;
    function refresh() {
      if (disposed) return;
      const ticket = ++request;
      setRows(undefined);
      setFailed(false);
      if (document.hidden) return;
      void load(view).then(list => {
        if (ticket === request) setRows(list);
      }).catch(() => {
        if (ticket === request) setFailed(true);
      });
    }
    const event = tokens ? "island-totp-changed" : "island-commands-changed";
    const stop = listen(event, refresh, { target: "island" }).catch(() => undefined);
    document.addEventListener("visibilitychange", refresh);
    refresh();
    return () => {
      disposed = true;
      request++;
      document.removeEventListener("visibilitychange", refresh);
      void stop.then(unlisten => unlisten?.());
    };
  }, [view, tokens, version]);

  const rail = useCardStrip(rows?.length ?? 0);
  return <section className="ishelf icopy" data-preview={view} aria-label={title}>
    <div className="ishelf-bar">
      {tokens ? <ShieldCheck size={15} /> : <Terminal size={15} />}
      <strong>{title}</strong>
      <small>{rows && t(rows.length + " 项", String(rows.length))}</small>
      {tokens && !!rows?.length && <Countdown />}
      <Button variant="plain" onClick={open}>
        {tokens ? t("管理令牌", "Manage tokens") : t("命令速查", "All commands")}<ExternalLink size={13}/>
      </Button>
      {(rail.edges.prev || rail.edges.next) && <>
        <Button variant="plain" aria-label={t("上一页", "Previous page")} disabled={!rail.edges.prev}
          onClick={() => rail.scroll(-1)}><ChevronLeft size={15}/></Button>
        <Button variant="plain" aria-label={t("下一页", "Next page")} disabled={!rail.edges.next}
          onClick={() => rail.scroll(1)}><ChevronRight size={15}/></Button>
      </>}
      <Button variant="plain" aria-label={t("关闭卡片", "Close cards")} onClick={close}><X size={15}/></Button>
    </div>
    {rows?.length ? <CopyStrip key={version + ":" + ("revision" in rows[0] ? rows[0].revision : "")}
      rows={rows} rail={rail} reload={reload} /> :
      <div className="icopy-empty" role="status">{failed ? <>
        {t("加载失败", "Load failed")}
        <Button variant="secondary" density="compact" onClick={reload}>{t("重试", "Retry")}</Button>
      </> : !rows ? t("加载中…", "Loading…") : tokens
        ? t("打开「管理令牌」添加第一个令牌", "Open Manage tokens to add your first token")
        : t("暂无命令", "No commands yet")}</div>}
  </section>;
}

function Countdown() {
  const [seconds, setSeconds] = useState(() => tokenClock(Date.now()).remaining);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function tick() {
      const now = Date.now();
      setSeconds(tokenClock(now).remaining);
      timer = setTimeout(tick, 1000 - now % 1000);
    }
    tick();
    return () => clearTimeout(timer);
  }, []);
  return <span className="icopy-clock" data-expiring={seconds <= 5}>
    <span><i style={{ width: seconds / 30 * 100 + "%" }}/></span>
    {t(seconds + " 秒后更新", seconds + "s left")}
  </span>;
}

function CopyStrip({ rows, reload, rail }: { rows: Card[]; reload: () => void; rail: ReturnType<typeof useCardStrip> }) {
  const [shown, setShown] = useState<{ id: string; step: number; code: string }>();
  const [copied, setCopied] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const request = useRef(0);
  useEffect(() => () => { request.current++; }, []);
  useEffect(() => {
    if (!shown) return;
    // A reveal lasts at most five seconds and never carries into a new step.
    const timeout = Math.min(5000, (shown.step + 1) * 30000 - Date.now());
    const timer = setTimeout(() => setShown(undefined), timeout);
    return () => clearTimeout(timer);
  }, [shown]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(undefined), 1400);
    return () => clearTimeout(timer);
  }, [copied]);

  async function run(row: Card, copy: boolean) {
    if (busy) return;
    setShown(undefined);
    setError(false);
    setCopied(undefined);
    if (!copy && shown?.id === row.id) return;
    const ticket = ++request.current;
    setBusy(true);
    try {
      if ("revision" in row) {
        const result = await requestTokenCode(row, copy);
        if (ticket === request.current && result && !document.hidden) setShown(result);
      } else {
        const { copyCommand } = await import("./commands");
        await copyCommand(row);
      }
      if (ticket === request.current && copy) setCopied(row.id);
    } catch {
      if (ticket === request.current) setError(true);
    } finally {
      if (ticket === request.current) setBusy(false);
    }
  }

  if (error) return <div className="icopy-empty" role="alert">
    {t("操作失败，请刷新后重试", "Action failed. Refresh and try again.")}
    <Button variant="secondary" density="compact" onClick={reload}>{t("刷新", "Refresh")}</Button>
  </div>;
  return <div className="icopy-list" aria-busy={busy} ref={rail.strip} onScroll={() => {
    rail.update();
    if (shown) setShown(undefined);
    if (busy) { request.current++; setBusy(false); }
  }}>
    {rows.map(row => {
      const token = "revision" in row;
      const code = shown?.id === row.id ? shown.code : undefined;
      const done = copied === row.id;
      const label = done ? t("已复制", "Copied") : token ? t("复制验证码", "Copy code") : t("复制", "Copy");
      const Icon = token ? ShieldCheck : row.kind === "shortcut" ? Keyboard : Terminal;
      return <article key={row.id}>
        <Button variant="plain" className="icopy-take" disabled={busy} onClick={() => void run(row, true)}
          aria-label={label + " · " + row.title} title={row.title}>
          <span className="icopy-heading"><Icon size={14}/>
            <span>{token ? row.title : row.category}</span>
            {!token && row.custom && row.priority && <Star size={12} fill="currentColor"/>}
          </span>
          {token ? <strong className="icopy-code">{code ? code.slice(0, 3) + " " + code.slice(3) : "••• •••"}</strong>
            : <><strong>{row.title}</strong>
              <small>{row.custom ? t("自定义", "Custom") : row.value}</small></>}
          <span className="icopy-action" data-copied={done} aria-live="polite">
            {done ? <Check size={13}/> : <Copy size={13}/>}{label}
          </span>
        </Button>
        {token && <Button variant="plain" className="icopy-show" disabled={busy} aria-pressed={!!code}
          aria-label={(code ? t("隐藏验证码", "Hide code") : t("显示验证码", "Show code")) + " · " + row.title}
          onClick={() => void run(row, false)}>{code ? <EyeOff size={15}/> : <Eye size={15}/>}</Button>}
      </article>;
    })}
  </div>;
}
