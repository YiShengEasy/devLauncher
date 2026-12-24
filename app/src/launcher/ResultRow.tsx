import { useState, type ReactNode } from "react";
import { Ellipsis, Eye, Film, ScanText, ArrowUpRight } from "lucide-react";
import { Button } from "../components/ui/controls";
import { t } from "../i18n";
import { primaryOption } from "./fileOptions";
import type { LauncherActionRecord } from "./actionIndex";
import { SendToPhone } from "./SendToPhone";
import { ProjectActions } from "./ProjectActions";
import { ContextActions } from "./SearchActions";

interface Props {
  record: LauncherActionRecord;
  selected: boolean;
  selectRow: () => void;
  menu: boolean;
  openMenu: () => void;
  dismiss: () => void;
  busy: boolean;
  primary: string;
  execute: () => void;
  fileAction?: (id: number, action: "reveal" | "copy" | "preview" | "path") => void;
  refresh?: (message?: string) => void;
  error: string;
  children: ReactNode;
}

function FileShortcuts({ record, fileAction }: Pick<Props, "record" | "fileAction">) {
  const [busy, lock] = useState(false);
  const [status, show] = useState("");
  const id = record.fileId;
  if (!id || !fileAction) return null;
  const option = !record.restrictedFile && primaryOption({ id, name: record.title });
  const Icon = option ? option.id === "copy-image-text" ? ScanText : option.id === "video-frames" ? Film : ArrowUpRight : Eye;
  const label = option ? option.label : t("快速查看", "Quick Look");
  return <>
    <div className="result-shortcuts">
      <Button density="compact" variant="ghost" title={label} aria-label={label}
        disabled={busy} onClick={() => {
          if (!option) return fileAction(id, "preview");
          lock(true);
          show(t("处理中…", "Working…"));
          void option.run().then(result => show(result || ""))
            .catch(e => show(String(e))).finally(() => lock(false));
        }}><Icon size={15}/>{option ? option.id === "copy-image-text" ? "OCR" : option.id === "video-frames" ? t("抽帧", "Frames") : option.label : t("预览", "Preview")}</Button>
      {!record.restrictedFile && <SendToPhone fileId={id} className="result-phone"/>}
    </div>
    {status && <div className="row-feedback" role="status">{status}
      {!busy && <Button density="compact" variant="ghost" onClick={() => show("")}>{t("关闭", "Dismiss")}</Button>}
    </div>}
  </>;
}

export function ResultRow({ record, selected, selectRow, menu, openMenu, dismiss, execute,
    fileAction, busy, primary, refresh, error, children }: Props) {
  const [hovered, hover] = useState(false);
  const dialog = (controls?: ReactNode) => <ContextActions record={record} primary={primary} dismiss={dismiss}
    busy={busy} error={error} fileAction={fileAction} refresh={refresh} execute={() => { dismiss(); execute(); }}>
    {controls}
  </ContextActions>;
  return <div className="launcher-row" data-current={selected || undefined}
    onPointerEnter={record.projectId ? () => hover(true) : undefined}
    onPointerLeave={record.projectId ? () => hover(false) : undefined}
    onFocus={event => { if (!menu && !event.target.closest("dialog")) selectRow(); }}
    onContextMenu={e => { if (!menu) { e.preventDefault(); openMenu(); } }}>
    <Button variant="plain" type="button" data-result-id={record.id} className="launcher-result"
      aria-current={selected || undefined} disabled={busy} onClick={execute}>
      {children}
    </Button>
    {record.projectId ? <ProjectActions key={JSON.stringify([record.projectId,record.planId,record.runId])}
      active={selected || hovered} selectedRow={selected} selectRow={selectRow} record={record} menu={menu ? dialog : undefined}/>
      : <>
        {record.fileId && <FileShortcuts record={record} fileAction={fileAction}/>}
        {menu && dialog()}
      </>}
    <Button className="result-more" variant="ghost" density="compact" aria-haspopup="dialog"
      title={t("更多操作", "More actions")} aria-label={t("更多操作", "More actions") + " · " + record.title}
      disabled={busy} onClick={openMenu}><Ellipsis size={16}/></Button>
  </div>;
}
