import { t as tr } from "./locale";
import { useEffect, useState } from "react";
import { Progress } from "antd";
import { api } from "./api";

type QuotaWindow = { minutes: number; remaining: number; resetAt?: number };

export function useQuota(identity: string | undefined, refreshEpoch: number) {
  const [windows, setWindows] = useState<QuotaWindow[]>();
  useEffect(() => {
    if (!identity) {
      setWindows(undefined);
      return;
    }
    const controller = new AbortController();
    let timer: number;
    let loading = false;
    async function read() {
      if (loading || document.hidden) return;
      loading = true;
      window.clearTimeout(timer);
      let next: QuotaWindow[] = [];
      try {
        const data = await api<{ windows: QuotaWindow[] }>("quota", undefined, identity, controller.signal);
        next = data.windows.filter(w => !w.resetAt || w.resetAt > Date.now());
      } catch { /* Account information is optional. Never infer a balance from a failed read. */ }
      if (controller.signal.aborted) return;
      loading = false;
      setWindows(next);
      const reset = Math.min(...next.map(w => w.resetAt ?? Infinity));
      timer = window.setTimeout(read, Math.min(60000, Math.max(1000, reset - Date.now() + 500)));
    }
    void read();
    document.addEventListener("visibilitychange", read);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", read);
    };
  }, [identity, refreshEpoch]);
  return identity ? windows : undefined;
}

function period(minutes: number) {
  if (minutes % 1440 === 0) return minutes / 1440 + tr(" 天", "d");
  if (minutes % 60 === 0) return minutes / 60 + tr(" 小时", "h");
  return minutes + tr(" 分钟", "min");
}

const resetTime = new Intl.DateTimeFormat(tr("zh-CN", "en-US"), {
  month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

function resetLabel(ms: number) {
  const time = resetTime.format(ms);
  return tr(`${time} 重置`, `Resets ${time}`);
}

function quotaLevel(remaining: number) {
  return remaining <= 10 ? "low" : remaining <= 25 ? "warning" : "normal";
}

export function Quota({ windows, compact }: { windows?: QuotaWindow[]; compact?: boolean }) {
  if (!windows?.length) return null;
  if (compact) {
    const lowest = windows.reduce((a, b) => a.remaining <= b.remaining ? a : b);
    return <span className="quota-summary" data-level={quotaLevel(lowest.remaining)}>
      {period(lowest.minutes)}{tr("剩余", " left")} {lowest.remaining}%
    </span>;
  }
  return <section className="quota" aria-label={tr("Codex 剩余额度", "Codex quota")}>
    {windows.map(({ minutes, remaining, resetAt }, index) => <div key={index} data-level={quotaLevel(remaining)}>
      <div className="spread">
        <span>{period(minutes)}{tr("剩余", " left")} <strong>{remaining}%</strong></span>
        {resetAt && <time dateTime={new Date(resetAt).toISOString()}>{resetLabel(resetAt)}</time>}
      </div>
      <Progress percent={remaining} status="normal" showInfo={false} size={["100%", 4]}
        strokeColor="var(--quota-color)" railColor="var(--rail)" />
    </div>)}
  </section>;
}
