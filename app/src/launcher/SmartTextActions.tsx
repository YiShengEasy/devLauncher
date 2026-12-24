import { Ellipsis } from "lucide-react";
import { Button, Input, Modal } from "../components/ui/controls";
import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { t } from "../i18n";
import { executeAction } from "./actionExecutor";
import { changedFields, classifyText, extractJson, renderJson } from "./contextActions";
import "./contextActions.css";

const QR = lazy(() => import("qrcode.react").then(m => ({ default: m.QRCodeSVG })));
const Curl = lazy(() => import("./CurlActions").then(m => ({ default: m.CurlActions })));

type CardActions = { candidate: NonNullable<ReturnType<typeof classifyText>>; onCompare: () => void };

export function SmartTextActions({ text, previous, historyId, link, card }: {
  text: string; historyId?: string; previous?: string; link?: boolean; card?: CardActions;
}) {
  const candidate = card?.candidate;
  const item = useMemo(() => candidate ?? classifyText(text), [candidate, text]);
  const [panel, show] = useState<"qr" | "query" | "diff" | "more" | "curl">();
  const [path, update] = useState("");
  const [notice, report] = useState("");
  const [result, display] = useState("");
  const [busy, lock] = useState(false);
  useEffect(() => {
    if (!candidate || !notice || panel) return;
    const timer = window.setTimeout(() => report(""), 1700);
    return () => window.clearTimeout(timer);
  }, [candidate, notice, panel]);
  if (!item) return null;

  function toggle(next: typeof panel) {
    show(panel === next ? undefined : next);
    report("");
    display("");
  }
  async function run(fn: () => Promise<void>) {
    if (busy) return;
    lock(true);
    report("");
    try { await fn(); }
    catch { report(t("操作未完成，请检查内容或大小", "Could not finish. Check content and size.")); }
    finally { lock(false); }
  }
  function copy(value: () => string) {
    void run(async () => {
      await invoke("set_clipboard_text", { text: value(), suppressHistory: true });
      report(t("已复制", "Copied"));
    });
  }
  async function compare() {
    toggle("diff");
    if (panel === "diff" || item?.kind !== "json") return;
    const older = historyId ? await invoke<string | null>("clipboard_action_text", { id: historyId, previous: true }) : previous;
    const prev = older && classifyText(older);
    if (!prev || prev.kind !== "json") { display(t("上一条不是 JSON", "Previous entry is not JSON")); return; }
    try {
      const diff = changedFields(prev.text, item.text);
      display(diff.length ? t("变化的顶层字段", "Changed top-level fields") + " · " + diff.slice(0, 30).join(", ") +
        (diff.length > 30 ? " …" : "") : t("顶层字段相同", "Same top-level fields"));
    } catch { display(t("内容太复杂", "Content too complex")); }
  }
  const minify = item.kind === "json" && <Button density="compact" disabled={busy}
    onClick={() => copy(() => renderJson(item.text, false))}>{t("压缩并复制", "Minify & copy")}</Button>;
  const controls = <>
    {item.kind === "curl" && (card
      ? <Button density="compact" onClick={() => toggle("curl")}>{t("导入 API Lab", "Import to API Lab")}</Button>
      : <Suspense fallback="cURL"><Curl text={item.text} /></Suspense>)}
    {item.kind === "json" && <>
      {!card && <strong>JSON</strong>}
      <Button density="compact" disabled={busy} onClick={() => copy(() => renderJson(item.text, true))}>{t("格式化并复制", "Format & copy")}</Button>
      {!card && minify}
      <Button density="compact" aria-expanded={panel === "query"} onClick={() => toggle("query")}>{t("提取字段", "Extract field")}</Button>
      {card && <>
        <Button density="compact" onClick={card.onCompare}>{t("对比 JSON", "Compare JSON")}</Button>
        <Button density="compact" aria-label={t("更多操作", "More actions")} aria-expanded={panel === "more"}
          onClick={() => toggle("more")}><Ellipsis size={16}/></Button>
      </>}
      {(previous !== undefined || historyId) && <Button density="compact" disabled={busy} aria-expanded={panel === "diff"} onClick={() => void run(compare)}>{t("与上一条比较", "Compare previous")}</Button>}
    </>}
    {item.kind === "time" && <>
      {!card && <strong>{item.date.toLocaleString()}</strong>}
      <Button density="compact" onClick={() => copy(() => item.date.toLocaleString())}>{t("复制本地时间", "Copy local time")}</Button>
      <Button density="compact" onClick={() => copy(() => item.date.toISOString())}>{t("复制 UTC", "Copy UTC")}</Button>
    </>}
    {item.kind === "url" && <>
      {link ? <Button density="compact" onClick={() => copy(() => item.text)}>{t("复制网址", "Copy URL")}</Button>
        : <Button density="compact" onClick={() => void run(() => executeAction({ type: "url", name: "URL", target: item.text }, {invoke}))}>{t("打开网址", "Open URL")}</Button>}
      {new TextEncoder().encode(item.text).length <= 1200 &&
        <Button density="compact" aria-expanded={panel === "qr"} onClick={() => toggle("qr")}>{t("生成二维码", "QR code")}</Button>}
    </>}
  </>;
  const details = panel && <div className="smart-detail">
      {panel === "more" && minify}
      {panel === "curl" && item.kind === "curl" && <Suspense fallback="cURL"><Curl text={item.text} /></Suspense>}
      {panel === "qr" && item.kind === "url" && <Suspense fallback="…"><QR value={item.text} size={192} marginSize={4}/></Suspense>}
      {panel === "query" && item.kind === "json" && <form onSubmit={e => {
        e.preventDefault();
        report("");
        const value = extractJson(item.text, path);
        if (!value) report(t("找不到字段", "Field not found"));
        display(value ?? "");
      }}>
        <Input density="compact" autoFocus placeholder="items[0].id" aria-label={t("字段路径", "Field path")} value={path}
          onChange={e => { update(e.target.value); display(""); report(""); }} />
        <Button density="compact" type="submit" disabled={!path.trim()}>{t("提取", "Extract")}</Button>
        {result && <Button density="compact" type="button" onClick={() => copy(() => result)}>{t("复制结果", "Copy result")}</Button>}
      </form>}
      {result && <pre>{result.slice(0, 2048)}{result.length > 2048 && "…"}</pre>}
      {card && notice && <span role="status">{notice}</span>}
      <Button density="compact" onClick={() => toggle(undefined)}>{t("收起", "Close")}</Button>
    </div>;
  if (!card) return <div className="smart-actions" data-tauri-drag-region="false">
    {controls}<span role="status">{notice}</span>{details}
  </div>;

  return <div className="smart-actions clipboard-tools" data-tauri-drag-region="false"
    onClick={event => event.stopPropagation()}>
    {controls}
    {!panel && notice && <span role="status">{notice}</span>}
    {details && <Modal className="clipboard-tool-detail" dismiss={() => toggle(undefined)}
      aria-label={t("剪贴板操作", "Clipboard actions")}>
      <div className="clipboard-source">{text.slice(0, 120)}</div>
      {details}
    </Modal>}
  </div>;
}
