const labels = {
  sending: "发送中…",
  sent: "已发送",
  queued: "已排队，等待电脑接手",
  paused: "已排队，请在电脑上恢复会话",
  working: "正在处理",
  replying: "正在回复",
};

export type ReplyPhase = keyof typeof labels;

export function ReplyProgress({ phase }: { phase: ReplyPhase }) {
  const pending = phase === "queued" || phase === "working" || phase === "replying";
  return <p className="reply-progress" data-phase={phase} role="status">
    {labels[phase]}
    {pending && <span aria-hidden="true"><i /><i /><i /></span>}
  </p>;
}
