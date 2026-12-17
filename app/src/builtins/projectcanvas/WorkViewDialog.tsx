import { Button, Input, Modal } from "@/components/ui/controls";
import { useState } from "react";

export type ViewEdit = "save" | "rename" | "delete";

export function WorkViewDialog({ mode, initialName, names, count, submit, close }: {
  mode: ViewEdit; initialName: string; names: string[]; count: number;
  submit: (name: string) => void; close: () => void;
}) {
  const [name, setName] = useState(initialName);
  const trimmed = name.trim();
  const duplicate = names.includes(trimmed);
  const title = mode === "save" ? "保存工作视图" : mode === "rename" ? "重命名工作视图" : "删除工作视图";
  return <Modal className="pc-view-dialog" aria-labelledby="pc-view-title"
    dismiss={close}>
    <form onSubmit={e => { e.preventDefault(); if (mode === "delete" || (trimmed && !duplicate)) submit(trimmed); }}>
      <h2 id="pc-view-title">{title}</h2>
      {mode === "delete" ? <p>删除「{initialName}」？原文件和其他视图会保留。</p> : <>
        {mode === "save" && <p>已选 {count} 个节点</p>}
        <label>视图名称<Input autoFocus required maxLength={80} value={name} onChange={e => setName(e.target.value)} /></label>
        {duplicate && <small role="alert">已有同名视图</small>}
      </>}
      <footer><Button type="button" onClick={close}>取消</Button>
        <Button type="submit" disabled={mode !== "delete" && (!trimmed || duplicate)}>{mode === "delete" ? "删除" : "保存"}</Button></footer>
    </form>
  </Modal>;
}
