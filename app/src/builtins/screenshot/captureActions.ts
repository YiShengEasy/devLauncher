import { t as trUi } from "../../i18n";
import type { Pt } from "./geometry";
import { readActiveScreenshotWorkflowRequest, type WorkflowCaptureInvoke } from "./workflowCapture";

export type Phase = "init" | "selecting" | "annotating";
const tools = {
  v: "move", n: "marker", b: "boxCallout", r: "rect", e: "ellipse",
  a: "arrow", p: "pencil", t: "text", m: "mosaic",
} as const;
export type Tool = typeof tools[keyof typeof tools];

// The report stores numbered notes separately so they remain editable.
// OCR may skip drawings, but must use the same mosaics as the visible crop.
export function includeAnnotation(kind: Exclude<Tool, "move">, target: "export" | "report" | "ocr") {
  if (target === "report") return kind !== "marker" && kind !== "boxCallout";
  if (target === "ocr") return kind === "mosaic";
  return true;
}

type Action = "cancel" | "confirm" | "copy" | "save" | "undo" | "redo" | "delete" | "edit" | "color" | "fullscreen"
  | "reselect" | "recapture" | "stage" | { nudge: Pt } | { tool: Tool };
type Key = Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "isComposing" | "repeat">;

export function captureShortcut(event: Key, phase: Phase, ocr: boolean, editing: boolean, selected = false): Action | null {
  if (event.isComposing || event.altKey) return null;
  const key = event.key.toLowerCase();
  if (event.repeat && !key.startsWith("arrow")) return null;
  if (key === "escape") return "cancel";
  if (phase === "init" || ocr) return null;
  if (event.metaKey || event.ctrlKey) {
    if (phase !== "annotating") return null;
    if ((key === "z" && event.shiftKey) || (key === "y" && event.ctrlKey && !event.shiftKey)) return "redo";
    if (event.shiftKey) return null;
    if (key === "c") return "copy";
    if (key === "s") return "save";
    if (key === "j") return "stage";
    if (key === "z") return "undo";
    return null;
  }
  if (key === "c") return "color";
  if (!editing && key === "f") return "fullscreen";
  if (phase === "selecting") return key === " " && !editing ? "recapture" : null;
  if (key === "enter") return "confirm";
  if (Object.hasOwn(tools, key)) return { tool: tools[key as keyof typeof tools] };
  if (selected && (key === "delete" || key === "backspace")) return "delete";
  if (selected && key === "f2") return "edit";
  if (editing && !selected) return null;
  if (key === "d" && !editing) return "reselect";
  const step = event.shiftKey ? 10 : 1;
  switch (key) {
    case "arrowleft": return { nudge: { x: -step, y: 0 } };
    case "arrowright": return { nudge: { x: step, y: 0 } };
    case "arrowup": return { nudge: { x: 0, y: -step } };
    case "arrowdown": return { nudge: { x: 0, y: step } };
    default: return null;
  }
}

type Overlay = { hide(): Promise<void>; show(): Promise<void>; setFocus(): Promise<void> };

export async function openRecorder(overlay: Overlay, invoke: WorkflowCaptureInvoke) {
  // A workflow can also claim an already visible screenshot window.
  if (await readActiveScreenshotWorkflowRequest(invoke)) {
    throw new Error(trUi("请先完成当前工作流截图", "Finish the workflow screenshot first"));
  }
  await overlay.hide();
  try {
    await invoke("toggle_screenrecord_window");
  } catch (error) {
    await overlay.show();
    await overlay.setFocus();
    throw error;
  }
}
