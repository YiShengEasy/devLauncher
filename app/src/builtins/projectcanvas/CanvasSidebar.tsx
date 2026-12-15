import { Button } from "@/components/ui/controls";
import { Bookmark, Clock3, Files, FolderTree, FolderOpen, Network, NotebookPen, PackageCheck, PanelLeftClose, PanelLeftOpen, Plus, Tags } from "lucide-react";
import { WorkspaceNavigator } from "./WorkspaceNavigator";
import type { FileView } from "./CanvasFilters";
import type { LibraryPage } from "./workspaceSession";

export type CanvasPage = FileView | LibraryPage;
const menu = [
  { page: "browser", name: "文件浏览", icon: FolderOpen },
  { page: "map", name: "项目导图", icon: FolderTree },
  { page: "all", name: "全部文件", icon: Files },
  { page: "marked", name: "标色文件", icon: Tags },
  { page: "notes", name: "文件备注", icon: NotebookPen },
  { page: "recent", name: "最近查看", icon: Clock3 },
  { page: "history", name: "交付记录", icon: PackageCheck },
] as const;

interface Props {
  page?: CanvasPage;
  views: {id: string; name: string}[];
  currentView: string;
  openView: (id: string) => void;
  onPage: (page: CanvasPage) => void;
  expanded: boolean;
  toggle: () => void;
  roots: string[];
  active?: string;
  searchFocus: number;
  navigate: (path: string) => void;
  addProjects: () => void;
  native: boolean;
}

export function CanvasSidebar({ page, views, currentView, openView, onPage, expanded, toggle, roots, active, searchFocus, navigate, addProjects, native }: Props) {
  return <aside className="pc-sidebar" data-expanded={expanded} aria-label="项目画布侧栏">
    <header className="pc-brand"><span><Network size={18} /></span>{expanded && <strong>项目画布</strong>}</header>
    <nav aria-label="项目画布菜单">
      {menu.map(({ page: target, name, icon: Icon }) =>
        <Button key={target} type="button" title={name} aria-label={name} aria-current={page === target ? "page" : undefined}
          onClick={() => onPage(target)}><Icon size={16}/>{expanded && name}</Button>)}
    </nav>
    {views.length > 0 && <nav className="pc-saved-views" aria-label="工作视图">
      {expanded && <h2>工作视图</h2>}
      {views.map(v => <Button key={v.id} aria-current={currentView === v.id ? "page" : undefined}
        title={v.name} aria-label={v.name} onClick={() => openView(v.id)}><Bookmark size={15}/>{expanded && <span>{v.name}</span>}</Button>)}
    </nav>}
    {expanded && <WorkspaceNavigator roots={roots} current={active} focusRequest={searchFocus} navigate={navigate}/>}
    <footer>
      <Button title="添加项目" aria-label="添加项目" disabled={!native} onClick={addProjects}><Plus size={16}/>{expanded && "添加项目"}</Button>
      <Button aria-label={expanded ? "收起侧栏" : "展开侧栏"} title={expanded ? "收起侧栏" : "展开侧栏"} onClick={toggle}>
        {expanded ? <PanelLeftClose size={16}/> : <PanelLeftOpen size={16}/>}
      </Button>
    </footer>
  </aside>;
}
