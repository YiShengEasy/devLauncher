import { useMemo, useState } from "react";
import { ArrowLeftRight, X } from "lucide-react";
import { Button, Modal, Select } from "../components/ui/controls";
import { t } from "../i18n";
import { type JsonEntry, jsonPair } from "./clipboardJson";
import { jsonChanges } from "./contextActions";

const pageSize = 20;

export function JsonComparison({ entries, current, close }: {
  entries: JsonEntry[]; current: string; close: () => void;
}) {
  const [{ left, right }, choose] = useState(() => jsonPair(entries, current));
  const [page, setPage] = useState(0);
  const labels = useMemo(() => entries.map(entry => ({
    value: entry.id,
    label: (entry.favorite ? "★ " : "#") + entry.index + " · " +
      (entry.note || entry.text).slice(0, 64).replace(/\s+/g, " "),
  })), [entries]);
  const rows = useMemo(() => {
    try { return left && right ? jsonChanges(left.text, right.text) : []; }
    catch { return undefined; }
  }, [left, right]);

  function pick(side: "left" | "right", id: string) {
    const selected = entries.find(entry => entry.id === id);
    if (!selected) return;
    choose(side === "left"
      ? { left: selected, right: selected === right ? left : right }
      : { left: selected === left ? right : left, right: selected });
    setPage(0);
  }

  return <Modal className="json-comparison" aria-label={t("对比 JSON", "Compare JSON")} dismiss={close}>
    <div className="json-heading">
      <strong>{t("对比 JSON", "Compare JSON")}</strong>
      {left && rows && <span role="status">{t(`${rows.length} 处差异`, `${rows.length} differences`)}</span>}
      <Button density="compact" variant="ghost" aria-label={t("关闭", "Close")} onClick={close}><X size={16}/></Button>
    </div>
    {!left || !right ? <p>{t("请再复制一条 JSON，或从收藏中添加一条。", "Copy another JSON entry to compare.")}</p> : <>
      <div className="json-selectors">
        <Select aria-label={t("变更前", "Before")} options={labels} value={left.id} onValueChange={id => pick("left", id)} />
        <Button density="compact" aria-label={t("交换两侧", "Swap sides")} onClick={() => pick("left", right.id)}>
          <ArrowLeftRight size={16}/>
        </Button>
        <Select aria-label={t("变更后", "After")} options={labels} value={right.id} onValueChange={id => pick("right", id)} />
      </div>
      <div className="json-legend"><span>− {t("变更前", "Before")}</span><span>+ {t("变更后", "After")}</span></div>
      <div className="json-scroll" key={JSON.stringify([left.id, right.id, page])}>
        {!rows ? t("结构过深、字段重复或数据过大", "Nesting, duplicate keys or size limit exceeded")
          : !rows.length ? t("内容相同", "No differences")
          : rows.slice(page * pageSize, (page + 1) * pageSize).map(row =>
            <section key={row.path} className="json-change">
              <code>{row.path}</code>
              <pre>{row.before ?? <em>{t("不存在", "Absent")}</em>}</pre>
              <pre>{row.after ?? <em>{t("不存在", "Absent")}</em>}</pre>
            </section>)}
      </div>
      {rows && rows.length > pageSize && <div className="json-pages">
        <Button density="compact" disabled={!page} onClick={() => setPage(page - 1)}>{t("上一页", "Previous")}</Button>
        {page + 1} / {Math.ceil(rows.length / pageSize)}
        <Button density="compact" disabled={(page + 1) * pageSize >= rows.length} onClick={() => setPage(page + 1)}>{t("下一页", "Next")}</Button>
      </div>}
    </>}
  </Modal>;
}
