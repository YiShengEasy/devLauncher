import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ChevronLeft, ChevronRight, List, Search, X } from "lucide-react";
import { t } from "./locale";
import type { Item } from "./api";

type Props = {
  feed: RefObject<HTMLElement | null>;
  items?: Item[];
  outgoing: readonly unknown[];
  older?: () => void;
  loading: boolean;
};

export function QuestionNav({ feed, items, outgoing, older, loading }: Props) {
  const sheet = useRef<HTMLDialogElement>(null);
  const [questions, setQuestions] = useState<HTMLElement[]>([]);
  const [index, setIndex] = useState(0);
  const [query, setQuery] = useState("");
  useLayoutEffect(() => {
    const el = feed.current;
    if (!el) return;
    // Include queued and optimistic messages in exactly the displayed order.
    const nodes = Array.from(el.querySelectorAll<HTMLElement>(".question"));
    setQuestions(nodes);
    function track() {
      if (!el) return;
      const top = el.getBoundingClientRect().top + 24;
      let i = nodes.length - 1;
      if (el.scrollHeight - el.scrollTop - el.clientHeight > 2) {
        while (i > 0 && nodes[i].getBoundingClientRect().top > top) i--;
      }
      setIndex(Math.max(0, i));
    }
    const frame = requestAnimationFrame(track);
    el.addEventListener("scroll", track);
    const observer = new ResizeObserver(track);
    observer.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      el.removeEventListener("scroll", track);
    };
  }, [feed, items, outgoing]);

  function jump(i: number) {
    const node = questions[i];
    const el = feed.current;
    if (!node || !el) return;
    sheet.current?.close();
    el.scrollTop += node.getBoundingClientRect().top - el.getBoundingClientRect().top - 12;
    setIndex(i);
    node.animate?.([{ outline: "2px solid #1766ed" }, { outline: "2px solid transparent" }], 1200);
  }
  const current = questions[index];
  if (!current) return null;
  const title = t("我的提问", "My questions");
  const matches = questions.map((node, i) => ({ i, text: node.textContent || t("附件", "Attachment") }))
    .filter(row => row.text.toLowerCase().includes(query.trim().toLowerCase()));
  return <>
    <nav className="qnav" aria-label={title}>
      <button disabled={!index} aria-label={t("上一条提问", "Previous question")} onClick={() => jump(index - 1)}><ChevronLeft size={20}/></button>
      <button onClick={() => jump(index)}><b>{index + 1} / {questions.length}</b><span>{current.textContent || t("附件", "Attachment")}</span></button>
      <button disabled={index === questions.length - 1} aria-label={t("下一条提问", "Next question")} onClick={() => jump(index + 1)}><ChevronRight size={20}/></button>
      <button aria-label={title} onClick={() => {
        sheet.current?.showModal();
        sheet.current?.querySelector('[aria-current]')?.scrollIntoView({ block: "nearest" });
      }}><List size={20}/></button>
    </nav>
    <dialog className="qsheet" aria-label={title} ref={sheet} onClose={() => setQuery("")}
      onClick={e => { if (e.target === e.currentTarget) sheet.current?.close(); }}>
      <section>
        <header><strong>{title}</strong> {questions.length}
          <button aria-label={t("关闭", "Close")} onClick={() => sheet.current?.close()}><X size={20}/></button>
        </header>
        <label><Search size={18}/><input type="search" placeholder={t("搜索提问", "Search questions")}
          value={query} onChange={e => setQuery(e.target.value)} /></label>
        <div>
          {older && <button disabled={loading} onClick={older}>{loading ? t("加载中…", "Loading…") : t("加载更早的记录", "Load earlier messages")}</button>}
          {!matches.length && <p>{t("未找到匹配的提问", "No matching questions")}</p>}
          {matches.map(({ i, text }) => <button key={i} aria-current={index === i || undefined} onClick={() => jump(i)}>
            <small>{String(i + 1).padStart(2, "0")}</small><span>{text}</span>
            {index === i && <small>{t("当前", "Current")}</small>}
          </button>)}
        </div>
      </section>
    </dialog>
  </>;
}
