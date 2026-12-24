import { t as tr } from "./locale";
import { useLayoutEffect, useState, type RefObject } from "react";
import { type HistoryPage, type SendReceipt } from "./api";

export type ReceivedPage = HistoryPage & { receivedAt: number };

// One measurement per mounted chat. All timestamps are relative to the same
// browser clock. Server processing is a duration inside the acknowledgement.
type Timing = {
  start: number;
  background?: boolean;
  confirmed?: number;
  queued?: boolean;
  serverMs?: number;
  questionId?: string;
  question?: number;
  replyId?: string;
  received?: number;
  visible?: number;
};

export function useReplyTiming(page: ReceivedPage | undefined, feed: RefObject<HTMLElement | null>, diff: boolean) {
  const [timing, setTiming] = useState<Timing>();

  function begin() {
    const start = performance.now();
    setTiming({ start, background: document.hidden });
    return (result?: SendReceipt) => {
      const confirmed = performance.now() - start;
      setTiming(t => t?.start !== start ? t : !result ? undefined : {
        ...t, confirmed, queued: !!result.queueId, serverMs: result.serverMs, questionId: result.userMessageId,
      });
    };
  }

  // Ignore an earlier turn finishing while our message is still queued.
  // The first history read can race the POST, so timestamp the read itself.
  useLayoutEffect(() => {
    if (!page || !timing?.questionId || timing.replyId || page.receivedAt < timing.start) return;
    const index = page.items.findIndex(item =>
      item.kind === "user" && (item.userMessageId ?? item.id) === timing.questionId);
    if (index === -1) return;
    const next = page.items.slice(index + 1).find(item =>
      item.kind === "user" || item.kind === "error" || (item.kind === "assistant" && item.text.trim()));
    const elapsed = page.receivedAt - timing.start;
    const reply = next?.kind === "assistant";
    if (timing.question == null || reply) setTiming({
      ...timing, question: timing.question ?? elapsed,
      ...(reply && { replyId: next.id, received: elapsed }),
    });
  }, [page, timing]);

  const tracking = timing && !timing.background && timing.visible == null;
  useLayoutEffect(() => {
    if (!tracking) return;
    const hide = () => {
      if (document.hidden) setTiming(t => t && { ...t, background: true });
    };
    document.addEventListener("visibilitychange", hide);
    return () => document.removeEventListener("visibilitychange", hide);
  }, [tracking]);

  // Intersection time approximates the first visible frame. Hidden tabs and
  // replies outside the scroll viewport must not be reported as displayed.
  const replyId = timing?.replyId;
  useLayoutEffect(() => {
    if (!tracking || !replyId || diff || typeof IntersectionObserver === "undefined") return;
    const node = feed.current?.querySelector(`[data-message-id="${CSS.escape(replyId)}"]`);
    if (!node) return;
    const observer = new IntersectionObserver(entries => {
      const frame = entries.find(e => e.isIntersecting && e.intersectionRect.height > 0);
      if (!frame || document.hidden || !node.isConnected || !node.textContent?.trim()) return;
      observer.disconnect();
      setTiming(t => t?.replyId === replyId && !t.background && t.visible == null
        ? { ...t, visible: frame.time - t.start } : t);
    }, { root: feed.current });
    observer.observe(node);
    return () => observer.disconnect();
  }, [feed, tracking, replyId, diff]);

  return { timing, begin };
}

function duration(ms?: number) {
  if (ms == null) return "—";
  return ms < 1000 ? Math.round(ms) + tr(" 毫秒", " ms") : (ms / 1000).toFixed(2) + tr(" 秒", " s");
}

export function ReplyTiming({ timing: t }: { timing: Timing }) {
  return <section className="reply-timing" aria-label={tr("最近一次发送耗时", "Last message timing")}>
    <small>{tr("从点击发送起累计", "Time since sending")}{t.background && tr(" · 曾切到后台，未计上屏", " · Render time unavailable while the tab was hidden.")}</small>
    <dl>
      <div><dt>{t.queued ? tr("排队确认", "Queued") : tr("发送确认", "Sent")}</dt><dd>{duration(t.confirmed)}</dd></div>
      <div><dt>{tr("读到提问", "Prompt synced")}</dt><dd>{duration(t.question)}</dd></div>
      <div><dt>{tr("收到首段", "Reply started")}</dt><dd>{duration(t.received)}</dd></div>
      <div><dt>{tr("首段上屏（约）", "First render (est.)")}</dt><dd>{duration(t.visible)}</dd></div>
    </dl>
    {t.serverMs != null && <small>{tr("发送确认中，Mac 处理用时", "Mac processing time")} {duration(t.serverMs)}</small>}
  </section>;
}
