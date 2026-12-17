import { useControls } from "./controls";
import { AlertCircle, Ban, CheckCircle2, Circle, CircleDashed, CircleHelp, Clock3, LoaderCircle, X } from "lucide-react";
import type { Status } from "./api";

export const statuses = {
  active: [LoaderCircle, "执行中"],
  waiting: [Clock3, "待确认"],
  interrupted: [Ban, "已停止"],
  completed: [CheckCircle2, "已完成"],
  failed: [AlertCircle, "失败"],
  idle: [Circle, "空闲"],
  unknown: [CircleHelp, "未知"],
} as const;

export function StatusLabel({ status }: { status: Status }) {
  const [Icon, label] = statuses[status] ?? statuses.unknown;
  return <span className={"status " + status}><Icon size={15} />{label}</span>;
}

export function relativeTime(ms: number) {
  const mins = Math.floor((Date.now() - ms) / 60000);
  if (mins < 1) return "刚刚";
  if (mins < 60) return mins + " 分钟前";
  if (mins < 1440) return Math.floor(mins / 60) + " 小时前";
  return new Date(ms).toLocaleDateString("zh-CN", { month: "short", day: "numeric" });
}

export function Notice({ text, dismiss }: { text: string; dismiss?: () => void }) {
  const { Feedback } = useControls();
  if (Feedback) return <Feedback text={text} dismiss={dismiss} />;
  return <div role="alert" className="notice">
    <span>{text}</span>
    {dismiss && <button className="icon" aria-label="关闭提示" onClick={dismiss}><X /></button>}
  </div>;
}

export function Empty({ children }: { children: React.ReactNode }) {
  const { Blank } = useControls();
  if (Blank) return <Blank>{children}</Blank>;
  return <p className="empty"><CircleDashed size={25} />{children}</p>;
}
