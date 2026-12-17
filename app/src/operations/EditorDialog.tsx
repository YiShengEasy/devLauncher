import type { ReactNode } from "react";
import { Modal } from "@/components/ui/controls";

export function EditorDialog({ title, onClose, children, busy }: {
  title: string; onClose: () => void; children: ReactNode; busy: boolean;
}) {
  return <Modal className="ops-dialog" aria-labelledby="ops-editor-title" dismiss={() => { if (!busy) onClose(); }}>
    <h2 id="ops-editor-title">{title}</h2>
    {children}
  </Modal>;
}
