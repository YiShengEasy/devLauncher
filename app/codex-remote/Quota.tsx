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
  if (minutes % 1440 === 0) return minutes / 1440 + " 天";
  if (minutes % 60 === 0) return minutes / 60 + " 小时";
  return minutes + " 分钟";
}

const resetTime = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
});

export function Quota({ windows, compact }: { windows?: QuotaWindow[]; compact?: boolean }) {
  if (!windows?.length) return null;
  if (compact) {
    const lowest = windows.reduce((a, b) => a.remaining <= b.remaining ? a : b);
    return <span className="quota-summary" data-low={lowest.remaining <= 10}>
      {period(lowest.minutes)}剩余 {lowest.remaining}%
    </span>;
  }
  return <section className="quota" aria-label="Codex 剩余额度">
    {windows.map(({ minutes, remaining, resetAt }, index) => <div key={index} data-low={remaining <= 10}>
      <div className="spread">
        <span>{period(minutes)}剩余 <strong>{remaining}%</strong></span>
        {resetAt && <time dateTime={new Date(resetAt).toISOString()}>{resetTime.format(resetAt)} 重置</time>}
      </div>
      <Progress percent={remaining} status="normal" showInfo={false} size={["100%", 4]}
        strokeColor="var(--quota-color)" railColor="#dfe6f0" />
    </div>)}
  </section>;
}
