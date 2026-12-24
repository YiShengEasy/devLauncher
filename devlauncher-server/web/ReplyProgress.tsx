import { t as tr } from "./locale";
const labels = {
  sending: tr("发送中…", "Sending…"),
  sent: tr("已发送", "Sent"),
  queued: tr("已排队，等待电脑接手", "Queued for desktop"),
  paused: tr("已排队，请在电脑上恢复会话", "Queued. Resume on desktop."),
  working: tr("正在处理", "Processing"),
  replying: tr("正在回复", "Replying"),
};

export type ReplyPhase = keyof typeof labels;

export function ReplyProgress({ phase }: { phase: ReplyPhase }) {
  const pending = phase === "queued" || phase === "working" || phase === "replying";
  return <p className="reply-progress" data-phase={phase} role="status">
    {labels[phase]}
    {pending && <span aria-hidden="true"><i /><i /><i /></span>}
  </p>;
}
