import "@/launcher/contextActions.css";
import { SendToPhone } from "@/launcher/SendToPhone";
import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { extension, classifyText } from "@/launcher/contentRegistry";
import { JsonComparison } from "@/launcher/JsonComparison";
import type { JsonEntry } from "@/launcher/clipboardJson";
import { Sheet } from "./Dialogs";
import { isMacPlatform } from "@/platform/shortcuts";
import { batchOptions, choices, preferred, prefer, fileOptions, type FileOption } from "@/launcher/fileOptions";
import { t as trUi } from "../../i18n";
import { Menu } from "@base-ui/react/menu";
import {
  Archive, ArrowUpRight, Copy, Ellipsis, Eye, FolderSearch, Inbox, Info, Link, RefreshCw, Star, Trash2,
  type LucideIcon,
} from "lucide-react";
import { Button, Input, Select, Modal } from "@/components/ui/controls";
import { hub, type HubFile } from "./api";

export type MenuAnchor = "button" | { getBoundingClientRect: () => DOMRect } | null;
type Action = Parameters<typeof hub.action>[1];
interface Props {
  runOption: (option: FileOption) => void;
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

export function FileActions({ selected, runOption, menu, setMenu, act, toggle, archive, canAnalyze, details, forget }: Props) {
  const single = selected.length === 1 ? selected[0] : undefined;
  const [sheet, display] = useState<"rule" | "rename" | "phone" | "compare">();
  const [value, edit] = useState("");
  const [pair, compare] = useState<JsonEntry[]>();
  const [archiveId, ready] = useState<number>();
  const close = () => display(undefined);
  const batch = single ? [] : batchOptions(selected);
  const actions = single ? fileOptions(single) : batch;
  const first = actions[0];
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
    {first && <Button density="compact" className="fh-quick" onClick={()=>runOption(first)}>
      <ArrowUpRight size={14}/>{first.label}
    </Button>}
    {single ? <>
      <Button density="compact" variant="primary" disabled={missing} onClick={() => act("open")} title={trUi("打开 (Enter)", "Open (Enter)")}><ArrowUpRight size={14}/>{trUi("打开", "Open")}</Button>
      <Button density="compact" disabled={missing} onClick={() => act("preview")} title={trUi("快速查看 (空格)", "Quick Look (Space)")}><Eye size={14}/>{trUi("预览", "Preview")}</Button>
      <Button density="compact" disabled={missing} onClick={() => act("reveal")} title={trUi("在 Finder 中定位 (⌘ Enter)", "Show in Finder (⌘ Enter)")}><FolderSearch size={14}/>{trUi("定位", "Locate")}</Button>
      {!missing && !single.sensitive && <SendToPhone fileId={single.id} className="context-send"/>}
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
            {menu && batch.length > 0 && <>
              {batch.map(option => <Menu.Item className="fh-command" key={option.id} onClick={() => {
                if (option.id === "rename") { edit(""); display("rename"); }
                else runOption(option);
              }}><Archive size={15}/>{option.label}</Menu.Item>)}
              {isMacPlatform() && item(ArrowUpRight,trUi("打包发送到手机","Send ZIP to phone"),()=>display("phone"))}
              {selected.length===2 && selected.every(f=>extension(f)==="json") &&
                item(ArrowUpRight,trUi("对比 JSON","Compare JSON"),()=>display("compare"))}
              <Menu.Separator/>
            </>}
            {single && <>
              {item(ArrowUpRight, trUi("打开", "Open"), () => act("open"), missing, "↵")}
              {item(Eye, trUi("预览", "Preview"), () => act("preview"), missing, trUi("空格", "Space"))}
              {item(FolderSearch, trUi("在 Finder 中定位", "Show in Finder"), () => act("reveal"), missing, "⌘ ↵")}
              {actions.map(option => <Menu.Item className="fh-command" key={option.id} onClick={() => runOption(option)}>
                <ArrowUpRight size={15}/>{option.label}
              </Menu.Item>)}
              {extension(single) && isMacPlatform() && item(Star, trUi("设置首选操作","Preferred action"), () => {
                edit(preferred(single)); display("rule");
              })}
              {item(Info, trUi("详情", "Details"), () => details(single))}
              <Menu.Separator/>
            </>}
            {item(Copy, trUi("复制文件", "Copy file"), () => act("copy"), missing, "⌘ C")}
            {item(Link, trUi("复制路径", "Copy path"), () => act("path"), missing, "⌘ ⇧ C")}
            <Menu.Separator/>
            {item(Star, favorite, () => toggle("favorite"))}
            {item(Inbox, temporary, () => toggle("temporary"))}
            {item(Archive, trUi("复制归档", "Archive a copy"), archive, missing || selected.every(f => f.archived))}
            {canAnalyze && item(RefreshCw, trUi("重新分析", "Analyze again"), () => act("analyze"), missing || selected.some(f => f.sensitive))}
            <Menu.Separator/>
            {item(Trash2, trUi("移出文件库", "Remove from library"), forget)}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
    {sheet==="rule" && single && <Sheet title={"." + extension(single) + " · " + trUi("首选操作","Preferred action")}
      action={trUi("保存","Save")} cancel={close} submit={async()=>prefer(single,value)}>
      <p>{trUi("在灵动岛、搜索和文件库中优先显示。点击后才执行。","Shown first in Island, search and library. Only runs on click.")}</p>
      <Select aria-label={trUi("首选操作","Preferred action")} value={value} onValueChange={edit}
        options={[{value:"",label:trUi("系统推荐","Suggested")},...choices(single)]}/>
    </Sheet>}
    {sheet==="rename" && <Sheet title={trUi("批量编号副本","Number copies")} action={trUi("创建副本","Create copies")}
      disabled={!value.trim()} cancel={close} submit={async()=>{
        const rename = batch.find(item=>item.id==="rename")!;
        runOption({...rename,run:()=>rename.run(value)});
      }}>
      <Input autoFocus maxLength={80} value={value} onChange={e=>edit(e.target.value)} placeholder={trUi("文件名前缀","File prefix")}/>
      <p>{value.trim() || trUi("示例","Example")}-001 · {selected.length} {trUi("个副本，保留原件和扩展名","copies, keeping originals and extensions")}</p>
    </Sheet>}
    {sheet==="phone" && <Sheet title={trUi("打包发送到手机","Send ZIP to phone")} action={trUi("打包","Pack")} cancel={close}
      submit={async()=>{
        const path = await invoke<string>("run_file_action",{action:"pack",fileIds:selected.map(f=>f.id)});
        const result = await hub.add([path],"temporary");
        if (!result.ids.length) throw new Error(result.errors.join(" · ") || trUi("暂存失败","Could not stage ZIP"));
        ready(result.ids[0]);
      }}>
      <p>{trUi("将在首个文件旁保存 ZIP 并加入暂存区。选择手机后才发送。","Save a ZIP beside the first file and stage it. Choose a phone to send.")}</p>
    </Sheet>}
    {archiveId && <Modal className="fh-sheet" aria-label="ZIP" dismiss={()=>ready(undefined)}>
      <div className="fh-line"><strong>ZIP</strong><SendToPhone fileId={archiveId} className="context-send"/>
        <Button onClick={()=>ready(undefined)}>{trUi("完成","Done")}</Button></div>
    </Modal>}
    {sheet==="compare" && <Sheet title={trUi("对比 JSON","Compare JSON")} action={trUi("对比","Compare")} cancel={close}
      submit={async()=>{
        const texts:string[]=JSON.parse(await invoke<string>("run_file_action",{action:"json-compare",fileIds:selected.map(f=>f.id)}));
        compare(texts.map((text,i)=>{
          if(classifyText(text)?.kind!=="json") throw new Error(trUi("请选择两个 JSON 对象或数组","Select two JSON objects or arrays"));
          return {id:String(selected[i].id),index:i+1,note:selected[i].name,text,favorite:false};
        }));
      }}><p>{selected.map(f=>f.name).join(" → ")}</p></Sheet>}
    {pair && <JsonComparison entries={pair} current={pair[1].id} close={()=>compare(undefined)}/>}
  </div>;
}
