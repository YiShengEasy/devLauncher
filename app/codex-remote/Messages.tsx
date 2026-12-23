import { t as tr, serviceMessage } from "./locale";
import { useControls } from "./controls";
import { memo, useEffect, useRef, useState } from "react";
import { Check, ChevronRight, Copy, FileDiff, Terminal, Wrench } from "lucide-react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Notice } from "./common";
import { inQueue, queuePrefix, type Item, type Prompt } from "./api";

const plugins = [remarkGfm];
const allowed = ["p","span","em","strong","blockquote","ul","ol","li","h1","h2","h3","h4","h5","h6",
  "br","hr","pre","code","del","table","thead","tr","th","td","tbody"];
const toolStatus: Record<string, string> = {
  inProgress: tr("执行中", "Running"), completed: tr("已完成", "Done"), failed: tr("失败", "Failed"), declined: tr("已拒绝", "Denied"), interrupted: tr("已停止", "Stopped"),
};

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Local HTTP connections may lack the asynchronous clipboard API.
    const field = document.createElement("textarea");
    field.readOnly = true;
    field.value = text;
    field.style.cssText = "position:fixed;top:0;left:0;opacity:0;font-size:16px";
    const previous = document.activeElement;
    document.body.append(field);
    try {
      field.focus({ preventScroll: true });
      field.select();
      field.setSelectionRange(0, text.length);
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      field.remove();
      if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
    }
  }
}

function ReplyCopy({ text }: { text: string }) {
  const { Action } = useControls();
  const [status, setStatus] = useState<"ready" | "done" | "failed">("ready");
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  async function copy() {
    const copied = await copyText(text);
    window.clearTimeout(timer.current);
    setStatus(copied ? "done" : "failed");
    timer.current = window.setTimeout(() => setStatus("ready"), 2400);
  }
  return <Action type="button" className="reply-copy" data-result={status} onClick={copy}>
    {status === "done" ? <Check size={16} /> : <Copy size={16} />}
    <span aria-live="polite">{status === "done" ? tr("已复制", "Copied") :
      status === "failed" ? tr("复制失败，请长按文字复制", "Long press the text to copy") : tr("复制回复", "Copy reply")}</span>
  </Action>;
}

const Message = memo(function Message({ item }: { item: Item }) {
  const { Pictures, mobileChat } = useControls();
  if (item.kind === "user") return <div className="question">{item.text}</div>;
  if (inQueue(item)) return <div className="question queued-question">{item.text.slice(queuePrefix.length)}</div>;
  if (item.kind === "assistant") return <div className="markdown" data-message-id={item.id}>
    <Markdown remarkPlugins={plugins} skipHtml allowedElements={allowed} unwrapDisallowed>{item.text}</Markdown>
    {Pictures && item.images?.length ? <Pictures images={item.images} /> : null}
    {mobileChat && item.text.trim() && <ReplyCopy text={item.text} />}
  </div>;
  if (item.kind === "error" || item.incomplete) return <Notice text={[serviceMessage(item.text), item.detail].filter(Boolean).join(" ")} />;
  const Icon = item.kind === "file" ? FileDiff : item.kind === "command" ? Terminal : Wrench;
  const label = <><Icon size={16} /><span>{item.kind === "tool" ? serviceMessage(item.text) : item.text}</span>
    {item.status && <small data-status={item.status}>{toolStatus[item.status] ?? item.status}</small>}</>;
  const longCommand = item.kind === "command" && (item.text.includes("\n") || item.text.length > 48);
  return item.detail || longCommand ? <details className="tool">
    <summary>{label}</summary>{item.detail && <pre>{item.detail}</pre>}
  </details> : <div className="tool">{label}</div>;
}, (a, b) => a.item.id === b.item.id && a.item.kind === b.item.kind && a.item.text === b.item.text &&
  a.item.detail === b.item.detail && a.item.status === b.item.status &&
  a.item.images?.length === b.item.images?.length &&
  !a.item.images?.some((image, i) => image.ref !== b.item.images?.[i].ref || image.alt !== b.item.images?.[i].alt));

function groupActivity(items: Item[]) {
  const rows: (Item | Item[])[] = [];
  for (const item of items) {
    if (item.kind !== "command" && item.kind !== "tool") {
      rows.push(item);
      continue;
    }
    const last = rows.at(-1);
    if (Array.isArray(last)) last.push(item);
    else rows.push([item]);
  }
  return rows;
}

export const MessageList = memo(function MessageList({ items }: { items: Item[] }) {
  const { Action } = useControls();
  // Anchor an open group to a member, so prepending history or appending
  // streamed commands doesn't reset the reader's choice.
  const [expanded, setExpanded] = useState(() => new Set<string>());
  return groupActivity(items).map(row => {
    if (!Array.isArray(row)) return <Message key={row.id} item={row} />;
    const anchor = row.find(item => expanded.has(item.id));
    const commands = row.filter(item => item.kind === "command").length;
    const tools = row.length - commands;
    const failed = row.filter(item => item.status === "failed").length;
    const running = row.some(item => item.status === "inProgress");
    const Icon = commands ? Terminal : Wrench;
    const label = [commands && tr(`${commands} 条命令`, commands === 1 ? "1 command" : `${commands} commands`), tools && tr(`${tools} 次工具调用`, tools === 1 ? "1 tool call" : `${tools} tool calls`)].filter(Boolean).join(" · ");
    return <div className="activity" key={"activity-" + (anchor ?? row[0]).id}>
      <Action className="activity-toggle" aria-expanded={!!anchor} onClick={() => {
        const next = new Set(expanded);
        if (anchor) next.delete(anchor.id);
        else next.add(row[0].id);
        setExpanded(next);
      }}>
        <Icon size={16} aria-hidden="true" />
        <span>{label}</span>
        {running && <small className="running">{tr("执行中", "Running")}</small>}
        {failed > 0 && <small className="danger">{failed} {tr("项失败", "failed")}</small>}
        <ChevronRight size={16} aria-hidden="true" />
      </Action>
      {anchor && <div className="activity-items">
        {row.map(item => <Message key={item.id} item={item} />)}
      </div>}
    </div>;
  });
});

export type Reply = { approve: boolean } | { answers: Record<string, string[]> };

export function RequestCard({ request, busy, submit, confirmAction }: {
  request: Prompt; busy: boolean; submit: (reply: Reply) => void;
  confirmAction: (message: string) => boolean | Promise<boolean>;
}) {
  const { Action, Answer } = useControls();
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const questions = request.questions ?? [];
  return <section className="request">
    <h3>{serviceMessage(request.title)}</h3>
    {request.detail && <pre>{request.detail}</pre>}
    {request.kind === "approval" ? <div className="actions">
      <Action intent="default" disabled={busy} className="secondary" onClick={() => submit({ approve: false })}>{tr("拒绝", "Deny")}</Action>
      <Action intent="primary" disabled={busy || request.blocked} className="primary" onClick={async () => {
        if (await confirmAction(serviceMessage(request.title))) submit({ approve: true });
      }}>{request.blocked ? tr("请在电脑批准", "Approve on desktop") : request.session ? tr("允许本会话", "Allow session") : tr("允许本次", "Allow once")}</Action>
    </div> : <form onSubmit={event => {
      event.preventDefault();
      submit({ answers: Object.fromEntries(questions.map(q => [q.id, [answers[q.id]]])) });
    }}>
      {questions.map(q => <fieldset disabled={busy} key={q.id}>
        <legend>{q.question}</legend>
        {q.options?.map(option =>
          <Action key={option.label} type="button" className="option" aria-pressed={answers[q.id] === option.label}
            onClick={() => setAnswers({ ...answers, [q.id]: option.label })}>
            {option.label}
            {option.description && <small>{option.description}</small>}
          </Action>)}
        <Answer required aria-label={q.question} type={q.isSecret ? "password" : "text"} autoComplete="off"
          placeholder={q.options?.length ? tr("也可以直接输入回答", "Or type your answer") : tr("输入回答", "Enter answer")} value={answers[q.id] ?? ""}
          onChange={e => setAnswers({ ...answers, [q.id]: e.target.value })} />
      </fieldset>)}
      <Action type="submit" intent="primary" className="primary block" disabled={busy || !questions.length || questions.some(q => !answers[q.id]?.trim())}>{tr("提交回答", "Submit")}</Action>
    </form>}
  </section>;
}
