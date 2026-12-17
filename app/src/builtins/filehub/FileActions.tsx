import { Menu } from "@base-ui/react/menu";
import {
  Archive, ArrowUpRight, Copy, Ellipsis, Eye, FolderSearch, Inbox, Info, Link, RefreshCw, Star, Trash2,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@/components/ui/controls";
import type { hub, HubFile } from "./api";

export type MenuAnchor = "button" | { getBoundingClientRect: () => DOMRect } | null;
type Action = Parameters<typeof hub.action>[1];
interface Props {
  selected: HubFile[];
  menu: MenuAnchor;
  setMenu: (anchor: MenuAnchor) => void;
  act: (action: Action) => void;
  toggle: (field: "favorite" | "temporary") => void;
  archive: () => void;
  canAnalyze: boolean;
  details: (file: HubFile) => void;
  forget: () => void;
}

export function FileActions({ selected, menu, setMenu, act, toggle, archive, canAnalyze, details, forget }: Props) {
  const single = selected.length === 1 ? selected[0] : undefined;
  const missing = selected.some(f => f.missing);
  const favorite = selected.every(f => f.favorite) ? "取消收藏" : "收藏";
  const temporary = selected.every(f => f.temporary) ? "移出暂存" : "暂存";
  const anchor = menu && menu !== "button" ? menu : undefined;
  function item(Icon: LucideIcon, label: string, run: () => void, disabled = false, key?: string) {
    return <Menu.Item className="fh-command" disabled={disabled} onClick={run}>
      <Icon size={15}/>{label}{key && <kbd>{key}</kbd>}
    </Menu.Item>;
  }
  return <div className="fh-actions">
    <strong>已选 {selected.length} 项</strong>
    <span className="fh-spacer"/>
    {single ? <>
      <Button density="compact" variant="primary" disabled={missing} onClick={() => act("open")} title="打开 (Enter)"><ArrowUpRight size={14}/>打开</Button>
      <Button density="compact" disabled={missing} onClick={() => act("preview")} title="快速查看 (空格)"><Eye size={14}/>预览</Button>
      <Button density="compact" disabled={missing} onClick={() => act("reveal")} title="在 Finder 中定位 (⌘ Enter)"><FolderSearch size={14}/>定位</Button>
    </> : <>
      <Button density="compact" variant="primary" disabled={missing} onClick={() => act("copy")}><Copy size={14}/>复制文件</Button>
      <Button density="compact" onClick={() => toggle("favorite")}><Star size={14}/>{favorite}</Button>
      <Button density="compact" onClick={() => toggle("temporary")}><Inbox size={14}/>{temporary}</Button>
    </>}
    <Menu.Root open={!!menu} onOpenChange={open => setMenu(open ? menu ?? "button" : null)}>
      <Menu.Trigger render={<Button density="compact" aria-label="更多操作"/>}><Ellipsis size={16}/>更多</Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner className="dl-positioner" anchor={anchor} side={anchor ? "right" : "top"}
          align={anchor ? "start" : "end"} sideOffset={anchor ? 2 : 6} collisionPadding={8}>
          <Menu.Popup aria-label="文件操作" className="dl-popup fh-menu" finalFocus={anchor ? () => document.querySelector<HTMLElement>(".fh-results") : undefined}>
            {single && <>
              {item(ArrowUpRight, "打开", () => act("open"), missing, "↵")}
              {item(Eye, "预览", () => act("preview"), missing, "空格")}
              {item(FolderSearch, "在 Finder 中定位", () => act("reveal"), missing, "⌘ ↵")}
              {item(Info, "详情", () => details(single))}
              <Menu.Separator/>
            </>}
            {item(Copy, "复制文件", () => act("copy"), missing, "⌘ C")}
            {item(Link, "复制路径", () => act("path"), missing, "⌘ ⇧ C")}
            <Menu.Separator/>
            {item(Star, favorite, () => toggle("favorite"))}
            {item(Inbox, temporary, () => toggle("temporary"))}
            {item(Archive, "归档", archive, missing || selected.every(f => f.archived))}
            {canAnalyze && item(RefreshCw, "重新分析", () => act("analyze"), missing || selected.some(f => f.sensitive))}
            <Menu.Separator/>
            {item(Trash2, "移出文件库", forget)}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  </div>;
}
