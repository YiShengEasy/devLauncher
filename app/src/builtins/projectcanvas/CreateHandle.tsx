import { Button } from "@/components/ui/controls";
import { useRef } from "react";
import type { Point, PlacedNode } from "./canvasModel";

interface Props {
  node: PlacedNode;
  disabled: boolean;
  onTrace: (node: PlacedNode, point: Point | null) => void;
  onDrop: (node: PlacedNode, point: Point, dragged: boolean) => void;
}

export function CreateHandle({ node, disabled, onTrace, onDrop }: Props) {
  const start = useRef<Point>({ x: 0, y: 0 });
  const pointer = useRef<number | null>(null);
  function clear() {
    pointer.current = null;
    onTrace(node, null);
  }
  return <Button className="pc-create-handle" disabled={disabled} aria-label={`从 ${node.name} 新建`}
    title="拖到空白处新建文件或文件夹"
    onKeyDown={(e) => { if (e.key === "Escape") clear(); }}
    onPointerDown={(e) => {
      if (e.button !== 0) return;
      pointer.current = e.pointerId;
      start.current = { x: e.clientX, y: e.clientY };
      e.currentTarget.setPointerCapture(e.pointerId);
      onTrace(node, { x: e.clientX, y: e.clientY });
    }}
    onPointerMove={(e) => {
      if (pointer.current === e.pointerId) onTrace(node, { x: e.clientX, y: e.clientY });
    }}
    onPointerUp={(e) => {
      if (pointer.current !== e.pointerId) return;
      clear();
      onDrop(node, { x: e.clientX, y: e.clientY }, Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) >= 4);
    }}
    onLostPointerCapture={clear}
    onClick={(e) => {
      if (e.detail !== 0) return;
      const rect = e.currentTarget.getBoundingClientRect();
      onDrop(node, { x: rect.right, y: rect.top }, false);
    }}>+</Button>;
}
