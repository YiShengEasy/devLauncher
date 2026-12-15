import { Button, Input } from "@/components/ui/controls";
import { useState } from "react";
import { Clock3, NotebookPen, Search } from "lucide-react";
import { fileName } from "./canvasModel";

interface Props {
  page: "notes" | "recent";
  recent: string[];
  notes: Record<string, string>;
  open: (path: string) => void;
}

export function FileCollection({ page, recent, notes, open }: Props) {
  const [query, setQuery] = useState("");
  const isNotes = page === "notes";
  const Icon = isNotes ? NotebookPen : Clock3;
  const paths = isNotes ? Object.keys(notes).filter(p => notes[p].trim()).sort() : recent;
  const needle = query.trim().toLocaleLowerCase();
  const matches = paths.filter(p => (p + (isNotes ? " " + notes[p] : "")).toLocaleLowerCase().includes(needle));
  return <section className="pc-library" aria-labelledby="pc-collection-title">
    <h1 id="pc-collection-title">{isNotes ? "文件备注" : "最近查看"}</h1>
    <label className="pc-find"><Search size={15}/><Input type="search" aria-label="筛选文件" value={query}
      placeholder={isNotes ? "搜索备注、文件名或路径" : "搜索文件名或路径"} onChange={e => setQuery(e.target.value)}/></label>
    {matches.map(path => <Button className="pc-collection-row" key={path} title={path} onClick={() => open(path)}>
      <Icon size={16}/><span><strong>{fileName(path)}</strong>{isNotes && <span>{notes[path]}</span>}<small>{path}</small></span>
    </Button>)}
    {!matches.length && <p>{needle ? "没有匹配的文件" : isNotes ? "在画布的节点详情中写下备注，即可在这里查找。" : "双击画布节点预览文件后，可在这里再次打开。"}</p>}
  </section>;
}
