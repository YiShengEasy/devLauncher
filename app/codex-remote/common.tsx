import { t as tr } from "./locale";
import { useControls } from "./controls";
import { AlertCircle, Ban, CheckCircle2, Circle, CircleDashed, CircleHelp, Clock3, LoaderCircle, X } from "lucide-react";
import type { Status } from "./api";

export const statuses = {
  active: [LoaderCircle, tr("执行中", "Running")],
  waiting: [Clock3, tr("待确认", "Pending")],
  interrupted: [Ban, tr("已停止", "Stopped")],
  completed: [CheckCircle2, tr("已完成", "Done")],
  failed: [AlertCircle, tr("失败", "Failed")],
  idle: [Circle, tr("空闲", "Idle")],
  unknown: [CircleHelp, tr("未知", "Unknown")],
} as const;

export function StatusLabel({ status }: { status: Status }) {
  const [Icon, label] = statuses[status] ?? statuses.unknown;
  return <span className={"status " + status}><Icon size={15} />{label}</span>;
}

export function relativeTime(ms: number) {
  const now = Date.now();
  const mins = Math.floor((now - ms) / 60000);
  if (mins < 1) return tr("刚刚", "Now");
  if (mins < 60) return mins + tr(" 分钟前", "m ago");
  if (mins < 1440) return Math.floor(mins / 60) + tr(" 小时前", "h ago");
  const date = new Date(ms);
  return date.toLocaleDateString(tr("zh-CN", "en-US"), {
    year: date.getFullYear() === new Date(now).getFullYear() ? undefined : "numeric",
    month: "short", day: "numeric",
  });
}

export function Notice({ text, dismiss }: { text: string; dismiss?: () => void }) {
  const { Feedback } = useControls();
  if (Feedback) return <Feedback text={text} dismiss={dismiss} />;
  return <div role="alert" className="notice">
    <span>{text}</span>
    {dismiss && <button className="icon" aria-label={tr("关闭提示", "Dismiss")} onClick={dismiss}><X /></button>}
  </div>;
}

export function Empty({ children }: { children: React.ReactNode }) {
  const { Blank } = useControls();
  if (Blank) return <Blank>{children}</Blank>;
  return <p className="empty"><CircleDashed size={25} />{children}</p>;
}
