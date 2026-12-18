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
  ["move", Move, "选择和移动标注 (V)"],
  ["marker", CircleDot, "编号和说明 (N)"],
  ["boxCallout", MessageSquarePlus, "框选并编号 (B)"],
  ["rect", Square, "矩形 (R) · 按住 Shift 画正方形"],
  ["ellipse", Circle, "椭圆 (E) · 按住 Shift 画圆"],
  ["arrow", MoveUpRight, "箭头 (A) · 按住 Shift 锁定方向"],
  ["pencil", Pencil, "画笔 (P)"],
  ["text", Type, "文字 (T)"],
  ["mosaic", Grid2X2, "马赛克 (M)"],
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
  const confirm = workflow ? "完成" : editing ? "保存到报告" : "复制并退出";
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
    <div ref={panel} className="shot-toolbar" role="toolbar" aria-label="截图标注"
      aria-busy={busy} inert={busy || props.ocrActive}
      style={{ top: position.y, left: position.x, visibility: props.ocrActive ? "hidden" : undefined }}
      onClick={event => {
        // Keep Enter mapped to the editor after a pointer click. Tab navigation still focuses buttons.
        if (event.detail > 0) (event.target as HTMLElement).closest("button")?.blur();
      }}>
      <Button variant="plain" className="shot-grip" title="拖动工具栏，双击归位" onDoubleClick={() => setManual(null)}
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
            <Button variant="ghost" density="compact" title="重新框选，保留原图标注 (D)" onClick={props.onReselect}><Scan />重选</Button>
            <Button variant="ghost" density="compact" title="选择全屏 (F)" onClick={props.onSelectFullScreen}><Maximize /></Button>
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
            <Button variant="ghost" density="compact" title={`线宽 ${Number(lineWidth.toFixed(2))} · 点击切换到 ${nextWidth}`} onClick={() => props.onWidth(nextWidth)}>
              <span className="shot-stroke" style={{ height: lineWidth }} />
            </Button>
          </div>
        </div>
        <div className="shot-row">
          <div className="shot-group">
            <Button variant="ghost" density="compact" title={`撤销标注 (${modifier}Z)`} disabled={!props.canUndo} onClick={props.onUndo}><Undo2 /></Button>
            <Button variant="ghost" density="compact" title={`重做标注 (${modifier}Shift+Z)`} disabled={!props.canRedo} onClick={props.onRedo}><Redo2 /></Button>
            <Button variant="ghost" density="compact" title="删除所选标注 (Delete)" disabled={!props.selected} onClick={props.onDelete}><Trash2 /></Button>
          </div>
          <div className="shot-group">
            <Button variant="ghost" density="compact" title={ocrBusy ? "正在识别截图文字" : "识别截图文字"} disabled={ocrBusy} onClick={props.onOcr}><ScanText /></Button>
            <Button variant="ghost" density="compact" title="钉住到屏幕" onClick={props.onPinScreenshot}><Pin /></Button>
            {!workflow && !editing && <Button variant="ghost" density="compact" title="存入截图问题报告" onClick={props.onPin}><NotebookPen /></Button>}
            {!workflow && <Button variant="ghost" density="compact" className="shot-stage" title={`放入文件库暂存区 (${modifier}J)`} onClick={props.onStage}><Inbox />暂存</Button>}
            <Button variant="ghost" density="compact" title={`保存 PNG${workflow ? "并完成工作流" : "并继续编辑"} (${modifier}S)`} onClick={props.onSave}><Download /></Button>
            <Button variant="ghost" density="compact" title={`复制并继续编辑 (${modifier}C)`} onClick={props.onCopy}><Copy /></Button>
          </div>
          <div className="shot-group">
            <Button variant="ghost" density="compact" title="取消截图" onClick={props.onCancel}><X /></Button>
            <Button variant="primary" density="compact" className="shot-confirm" title={`${workflow ? "完成工作流截图" : confirm} (Enter)`} onClick={props.onConfirm}>
              <Check />{confirm}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
