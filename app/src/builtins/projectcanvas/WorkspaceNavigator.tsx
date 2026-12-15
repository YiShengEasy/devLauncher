import { Button, Input } from "@/components/ui/controls";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { File, Folder, Search } from "lucide-react";
import { fileName, type FileNode } from "./canvasModel";

interface Props {
  roots: string[];
  current?: string;
  focusRequest: number;
  navigate: (path: string) => void;
}
interface Matches { items: FileNode[]; limited: boolean; skipped: number }

export function WorkspaceNavigator({ roots, current, focusRequest, navigate }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<Matches>();
  const [error, setError] = useState("");
  const [index, setIndex] = useState(0);
  useEffect(() => { if (focusRequest) { input.current?.focus(); input.current?.select(); } }, [focusRequest]);
  useEffect(() => {
    let live = true;
    setMatches(undefined); setError(""); setIndex(0);
    const timer = setTimeout(() => {
      if (!query.trim()) return;
      invoke<Matches>("project_canvas_search", { roots, query }).then(
        result => { if (live) setMatches(result); },
        reason => { if (live) setError(String(reason)); },
      );
    }, 200);
    return () => { live = false; clearTimeout(timer); };
  }, [query, roots]);
  const searching = Boolean(query.trim());
  const results = matches?.items ?? [];
  function row(path: string, directory: boolean, highlighted = false) {
    const Icon = directory ? Folder : File;
    return <Button key={path} type="button" title={path} data-highlight={highlighted || current === path}
      onClick={() => navigate(path)}><Icon size={14}/><span><strong>{fileName(path)}</strong><small>{path}</small></span></Button>;
  }
  return <div className="pc-navigator" aria-label="工作区导航">
    <label className="pc-find"><Search size={14}/><Input ref={input} type="search" value={query} aria-label="查找项目文件"
      placeholder="查找项目文件" onChange={e => setQuery(e.target.value)}
      onKeyDown={e => {
        if (e.key === "Escape") { e.stopPropagation(); setQuery(""); }
        if (e.key === "Enter" && results[index]) { e.preventDefault(); navigate(results[index].path); }
        if ((e.key === "ArrowDown" || e.key === "ArrowUp") && results.length) {
          e.preventDefault();
          const next = (index + (e.key === "ArrowDown" ? 1 : -1) + results.length) % results.length;
          setIndex(next);
          document.getElementById("pc-result-" + next)?.scrollIntoView({block:"nearest"});
        }
      }}/>{!query && <kbd>{navigator.platform.startsWith("Mac") ? "⌘K" : "Ctrl K"}</kbd>}</label>
    {searching ? <section><h3>搜索结果 {matches && results.length}</h3>
      {error ? <p role="alert">{error}</p> : !matches ? <p role="status">正在查找…</p> : <>
        {!results.length && <p>未找到匹配的文件或目录</p>}
        {results.map((n,i) => <div id={"pc-result-"+i} key={n.path}>{row(n.path,n.directory,index===i)}</div>)}
        {matches.limited && <p>已显示前 80 项，请细化文件名。</p>}
        {matches.skipped > 0 && <p>{matches.skipped} 个目录无法读取</p>}
      </>}
    </section> : <>
      <section><h3>项目 <span>{roots.length}</span></h3>{roots.map(path => row(path,true))}</section>
    </>}
  </div>;
}
