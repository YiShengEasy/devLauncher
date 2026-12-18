import { t as trUi } from "../../i18n";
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
  const favorite = selected.every(f => f.favorite) ? trUi("取消收藏", "Unfavorite") : trUi("收藏", "Favorite");
  const temporary = selected.every(f => f.temporary) ? trUi("移出暂存", "Unstage") : trUi("暂存", "Stage");
  const anchor = menu && menu !== "button" ? menu : undefined;
  function item(Icon: LucideIcon, label: string, run: () => void, disabled = false, key?: string) {
    return <Menu.Item className="fh-command" disabled={disabled} onClick={run}>
      <Icon size={15}/>{label}{key && <kbd>{key}</kbd>}
    </Menu.Item>;
  }
  return <div className="fh-actions">
    <strong>{trUi("已选", "Selected ")} {selected.length} {trUi("项", " items")}</strong>
    <span className="fh-spacer"/>
    {single ? <>
      <Button density="compact" variant="primary" disabled={missing} onClick={() => act("open")} title={trUi("打开 (Enter)", "Open (Enter)")}><ArrowUpRight size={14}/>{trUi("打开", "Open")}</Button>
      <Button density="compact" disabled={missing} onClick={() => act("preview")} title={trUi("快速查看 (空格)", "Quick Look (Space)")}><Eye size={14}/>{trUi("预览", "Preview")}</Button>
      <Button density="compact" disabled={missing} onClick={() => act("reveal")} title={trUi("在 Finder 中定位 (⌘ Enter)", "Show in Finder (⌘ Enter)")}><FolderSearch size={14}/>{trUi("定位", "Locate")}</Button>
    </> : <>
      <Button density="compact" variant="primary" disabled={missing} onClick={() => act("copy")}><Copy size={14}/>{trUi("复制文件", "Copy file")}</Button>
      <Button density="compact" onClick={() => toggle("favorite")}><Star size={14}/>{favorite}</Button>
      <Button density="compact" onClick={() => toggle("temporary")}><Inbox size={14}/>{temporary}</Button>
    </>}
    <Menu.Root open={!!menu} onOpenChange={open => setMenu(open ? menu ?? "button" : null)}>
      <Menu.Trigger render={<Button density="compact" aria-label={trUi("更多操作", "More actions")}/>}><Ellipsis size={16}/>{trUi("更多", "More")}</Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner className="dl-positioner" anchor={anchor} side={anchor ? "right" : "top"}
          align={anchor ? "start" : "end"} sideOffset={anchor ? 2 : 6} collisionPadding={8}>
          <Menu.Popup aria-label={trUi("文件操作", "File actions")} className="dl-popup fh-menu" finalFocus={anchor ? () => document.querySelector<HTMLElement>(".fh-results") : undefined}>
            {single && <>
              {item(ArrowUpRight, trUi("打开", "Open"), () => act("open"), missing, "↵")}
              {item(Eye, trUi("预览", "Preview"), () => act("preview"), missing, trUi("空格", "Space"))}
              {item(FolderSearch, trUi("在 Finder 中定位", "Show in Finder"), () => act("reveal"), missing, "⌘ ↵")}
              {item(Info, trUi("详情", "Details"), () => details(single))}
              <Menu.Separator/>
            </>}
            {item(Copy, trUi("复制文件", "Copy file"), () => act("copy"), missing, "⌘ C")}
            {item(Link, trUi("复制路径", "Copy path"), () => act("path"), missing, "⌘ ⇧ C")}
            <Menu.Separator/>
            {item(Star, favorite, () => toggle("favorite"))}
            {item(Inbox, temporary, () => toggle("temporary"))}
            {item(Archive, trUi("归档", "Archive"), archive, missing || selected.every(f => f.archived))}
            {canAnalyze && item(RefreshCw, trUi("重新分析", "Analyze again"), () => act("analyze"), missing || selected.some(f => f.sensitive))}
            <Menu.Separator/>
            {item(Trash2, trUi("移出文件库", "Remove from library"), forget)}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  </div>;
}
