import { Input, Select } from "@/components/ui/controls";
import { fileName } from "./canvasModel";
import { colors, palette, type MarkColor } from "./colorMarks";
import type { WorkspaceSession } from "./workspaceSession";

export type FileView = WorkspaceSession["view"];
interface Props {
  view: "all" | "marked";
  locations: string[];
  scope: string;
  setScope: (path: string) => void;
  query: string;
  setQuery: (query: string) => void;
  color: MarkColor | "";
  setColor: (color: MarkColor | "") => void;
  count: number;
  scanning: boolean;
}

export function CanvasFilters({ view, locations, scope, setScope, query, setQuery, color, setColor, count, scanning }: Props) {
  return <div className="pc-filters" role="group" aria-label="画布筛选">
    <Select aria-label="浏览范围" value={scope} onValueChange={setScope}>
      <option value="">所有项目与引用</option>
      {Array.from(new Set([...locations, ...(scope ? [scope] : [])])).map(p =>
        <option key={p} value={p}>{fileName(p)} · {p}</option>)}
    </Select>
    <Input type="search" aria-label="筛选画布文件" placeholder="按名称或路径筛选" value={query}
      onChange={e => setQuery(e.target.value)}/>
    {view === "marked" && <Select aria-label="筛选标色" value={color}
      onValueChange={value => setColor(value as MarkColor | "")}>
      <option value="">所有颜色</option>
      {colors.map(c => <option key={c} value={c}>{palette[c].label}</option>)}
    </Select>}
    <small role="status">{scanning && "正在读取 · "}{count} 项{view === "all" && " · 同级标色优先"}</small>
  </div>;
}
