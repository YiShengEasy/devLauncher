import { useControls } from "./controls";
import { memo, useState } from "react";
import { ChevronRight, FileDiff, Terminal, Wrench } from "lucide-react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Notice } from "./common";
import { inQueue, queuePrefix, type Item, type Prompt } from "./api";

const plugins = [remarkGfm];
const allowed = ["p","span","em","strong","blockquote","ul","ol","li","h1","h2","h3","h4","h5","h6",
  "br","hr","pre","code","del","table","thead","tr","th","td","tbody"];
const toolStatus: Record<string, string> = {
  inProgress: "执行中", completed: "已完成", failed: "失败", declined: "已拒绝", interrupted: "已停止",
};

const Message = memo(function Message({ item }: { item: Item }) {
  const { Pictures } = useControls();
  if (item.kind === "user") return <div className="question">{item.text}</div>;
  if (inQueue(item)) return <div className="question queued-question">{item.text.slice(queuePrefix.length)}</div>;
  if (item.kind === "assistant") return <div className="markdown" data-message-id={item.id}>
    <Markdown remarkPlugins={plugins} skipHtml allowedElements={allowed} unwrapDisallowed>{item.text}</Markdown>
    {Pictures && item.images?.length ? <Pictures images={item.images} /> : null}
  </div>;
  if (item.kind === "error" || item.incomplete) return <Notice text={[item.text, item.detail].filter(Boolean).join(" ")} />;
  const Icon = item.kind === "file" ? FileDiff : item.kind === "command" ? Terminal : Wrench;
  const label = <><Icon size={16} /><span>{item.text}</span>
    {item.status && <small className={item.status === "failed" ? "danger" : undefined}>{toolStatus[item.status] ?? item.status}</small>}</>;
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
    const label = [commands && `${commands} 条命令`, tools && `${tools} 次工具调用`].filter(Boolean).join(" · ");
    return <div className="activity" key={"activity-" + (anchor ?? row[0]).id}>
      <Action className="activity-toggle" aria-expanded={!!anchor} onClick={() => {
        const next = new Set(expanded);
        if (anchor) next.delete(anchor.id);
        else next.add(row[0].id);
        setExpanded(next);
      }}>
        <Icon size={16} aria-hidden="true" />
        <span>{label}</span>
        {running && <small className="running">执行中</small>}
        {failed > 0 && <small className="danger">{failed} 项失败</small>}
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
    <h3>{request.title}</h3>
    {request.detail && <pre>{request.detail}</pre>}
    {request.kind === "approval" ? <div className="actions">
      <Action intent="default" disabled={busy} className="secondary" onClick={() => submit({ approve: false })}>拒绝</Action>
      <Action intent="primary" disabled={busy || request.blocked} className="primary" onClick={async () => {
        if (await confirmAction(request.title)) submit({ approve: true });
      }}>{request.blocked ? "请在电脑批准" : request.session ? "允许本会话" : "允许本次"}</Action>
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
          placeholder={q.options?.length ? "也可以直接输入回答" : "输入回答"} value={answers[q.id] ?? ""}
          onChange={e => setAnswers({ ...answers, [q.id]: e.target.value })} />
      </fieldset>)}
      <Action type="submit" intent="primary" className="primary block" disabled={busy || !questions.length || questions.some(q => !answers[q.id]?.trim())}>提交回答</Action>
    </form>}
  </section>;
}
