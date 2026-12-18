import { t as trUi } from "../../i18n";
import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/controls";
import {
  Check, Circle, CircleDot, Copy, Download, Grid2X2, GripVertical, Maximize, MessageSquarePlus,
  Inbox, Move, MoveUpRight, NotebookPen, Pencil, Pin, Redo2, Scan, ScanText, Square, Trash2, Type, Undo2, X,
} from "lucide-react";
import type { Tool } from "./captureActions";
import { clamp, placeFloatingPanel, type Pt, type Rect } from "./geometry";

const modifier = /Mac/.test(navigator.platform) ? "⌘" : "Ctrl+";
const colors = ["#ff3b30", "#ffcc00", "#34c759", "#007aff"];
const tools = [
  ["move", Move, trUi("选择和移动标注 (V)", "Select and move (V)")],
  ["marker", CircleDot, trUi("编号和说明 (N)", "Number and note (N)")],
  ["boxCallout", MessageSquarePlus, trUi("框选并编号 (B)", "Box and number (B)")],
  ["rect", Square, trUi("矩形 (R) · 按住 Shift 画正方形", "Rectangle (R) · Shift for square")],
  ["ellipse", Circle, trUi("椭圆 (E) · 按住 Shift 画圆", "Ellipse (E) · Shift for circle")],
  ["arrow", MoveUpRight, trUi("箭头 (A) · 按住 Shift 锁定方向", "Arrow (A) · Shift to snap")],
  ["pencil", Pencil, trUi("画笔 (P)", "Pen (P)")],
  ["text", Type, trUi("文字 (T)", "Text (T)")],
  ["mosaic", Grid2X2, trUi("马赛克 (M)", "Pixelate (M)")],
] as const;

interface ToolbarProps {
  selection: Rect;
  activeTool: Tool | null;
  activeColor: string;
  lineWidth: number;
  onTool: (tool: Tool | null) => void;
  onColor: (color: string) => void;
  onWidth: (width: number) => void;
  selected: boolean;
  onDelete: () => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onSelectFullScreen: () => void;
  onReselect: () => void;
  editing: boolean;
  workflow: boolean;
  busy: boolean;
  onPinScreenshot: () => void;
  onCopy: () => void;
  onOcr: () => void;
  onSave: () => void;
  onStage: () => void;
  onPin: () => void;
  onCancel: () => void;
  onConfirm: () => void;
  ocrBusy: boolean;
  ocrActive: boolean;
}

export function ScreenshotToolbar(props: ToolbarProps) {
  const { selection, activeTool, activeColor, lineWidth, editing, workflow, busy, ocrBusy } = props;
  const panel = useRef<HTMLDivElement>(null);
  const drag = useRef<Pt | null>(null);
  const [manual, setManual] = useState<Pt | null>(null);
  const [position, setPosition] = useState<Pt>({ x: 8, y: 8 });
  const confirm = workflow ? trUi("完成", "Done") : editing ? trUi("保存到报告", "Save to report") : trUi("复制并退出", "Copy and exit");
  const nextWidth = lineWidth < 4 ? 4 : lineWidth < 6 ? 6 : 2;

  useLayoutEffect(() => {
    const node = panel.current!;
    const place = () => {
      const size = { w: node.offsetWidth, h: node.offsetHeight };
      const viewport = { w: window.innerWidth, h: window.innerHeight };
      const point = manual ? {
        x: clamp(manual.x, 8, viewport.w - size.w - 8),
        y: clamp(manual.y, 8, viewport.h - size.h - 8),
      } : placeFloatingPanel(selection, size, viewport);
      // Leave room for the 22px dimension label above a low selection.
      if (!manual && !editing && point.y < selection.y) point.y = Math.max(8, point.y - 28);
      setPosition(prev => prev.x === point.x && prev.y === point.y ? prev : point);
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(node);
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [selection, manual, editing]);

  return (
    <div ref={panel} className="shot-toolbar" role="toolbar" aria-label={trUi("截图标注", "Annotate")}
      aria-busy={busy} inert={busy || props.ocrActive}
      style={{ top: position.y, left: position.x, visibility: props.ocrActive ? "hidden" : undefined }}
      onClick={event => {
        // Keep Enter mapped to the editor after a pointer click. Tab navigation still focuses buttons.
        if (event.detail > 0) (event.target as HTMLElement).closest("button")?.blur();
      }}>
      <Button variant="plain" className="shot-grip" title={trUi("拖动工具栏，双击归位", "Drag toolbar, double-click to reset")} onDoubleClick={() => setManual(null)}
        onPointerDown={e => {
          if (!e.isPrimary || e.button !== 0) return;
          drag.current = { x: e.clientX - position.x, y: e.clientY - position.y };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={e => {
          if (drag.current && e.currentTarget.hasPointerCapture(e.pointerId)) {
            setManual({ x: e.clientX - drag.current.x, y: e.clientY - drag.current.y });
          }
        }}
        onLostPointerCapture={() => { drag.current = null; }}>
        <GripVertical />
      </Button>
      <div className="shot-rows">
        <div className="shot-row">
          {!editing && <div className="shot-group">
            <Button variant="ghost" density="compact" title={trUi("重新框选，保留原图标注 (D)", "Reselect and keep annotations (D)")} onClick={props.onReselect}><Scan />{trUi("重选", "Reselect")}</Button>
            <Button variant="ghost" density="compact" title={trUi("选择全屏 (F)", "Full screen (F)")} onClick={props.onSelectFullScreen}><Maximize /></Button>
          </div>}
          <div className="shot-group">
            {tools.map(([tool, Icon, title]) => (
              <Button variant="ghost" density="compact" key={tool} title={title} aria-pressed={activeTool === tool}
                onClick={() => props.onTool(activeTool === tool ? null : tool)}><Icon /></Button>
            ))}
          </div>
          <div className="shot-group">
            {colors.map(color => (
              <Button variant="ghost" density="compact" key={color} title={color} className="shot-color" aria-pressed={activeColor === color}
                onClick={() => props.onColor(color)}><span style={{ background: color }} /></Button>
            ))}
            <Button variant="ghost" density="compact" title={trUi(`线宽 ${Number(lineWidth.toFixed(2))} · 点击切换到 ${nextWidth}`, `Width ${Number(lineWidth.toFixed(2))} · Switch to ${nextWidth}`)} onClick={() => props.onWidth(nextWidth)}>
              <span className="shot-stroke" style={{ height: lineWidth }} />
            </Button>
          </div>
        </div>
        <div className="shot-row">
          <div className="shot-group">
            <Button variant="ghost" density="compact" title={trUi(`撤销标注 (${modifier}Z)`, `Undo (${modifier}Z)`)} disabled={!props.canUndo} onClick={props.onUndo}><Undo2 /></Button>
            <Button variant="ghost" density="compact" title={trUi(`重做标注 (${modifier}Shift+Z)`, `Redo (${modifier}Shift+Z)`)} disabled={!props.canRedo} onClick={props.onRedo}><Redo2 /></Button>
            <Button variant="ghost" density="compact" title={trUi("删除所选标注 (Delete)", "Remove annotation (Delete)")} disabled={!props.selected} onClick={props.onDelete}><Trash2 /></Button>
          </div>
          <div className="shot-group">
            <Button variant="ghost" density="compact" title={ocrBusy ? trUi("正在识别截图文字", "Reading text") : trUi("识别截图文字", "Extract text")} disabled={ocrBusy} onClick={props.onOcr}><ScanText /></Button>
            <Button variant="ghost" density="compact" title={trUi("钉住到屏幕", "Pin to screen")} onClick={props.onPinScreenshot}><Pin /></Button>
            {!workflow && !editing && <Button variant="ghost" density="compact" title={trUi("存入截图问题报告", "Save to report")} onClick={props.onPin}><NotebookPen /></Button>}
            {!workflow && <Button variant="ghost" density="compact" className="shot-stage" title={trUi(`放入文件库暂存区 (${modifier}J)`, `Stage in File Library (${modifier}J)`)} onClick={props.onStage}><Inbox />{trUi("暂存", "Stage")}</Button>}
            <Button variant="ghost" density="compact" title={trUi(`保存 PNG${workflow ? "并完成工作流" : "并继续编辑"} (${modifier}S)`, `Save PNG and ${workflow ? "finish" : "keep editing"} (${modifier}S)`)} onClick={props.onSave}><Download /></Button>
            <Button variant="ghost" density="compact" title={trUi(`复制并继续编辑 (${modifier}C)`, `Copy and keep editing (${modifier}C)`)} onClick={props.onCopy}><Copy /></Button>
          </div>
          <div className="shot-group">
            <Button variant="ghost" density="compact" title={trUi("取消截图", "Cancel capture")} onClick={props.onCancel}><X /></Button>
            <Button variant="primary" density="compact" className="shot-confirm" title={trUi(`${workflow ? "完成工作流截图" : confirm} (Enter)`, `${workflow ? "Finish workflow" : confirm} (Enter)`)} onClick={props.onConfirm}>
              <Check />{confirm}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
