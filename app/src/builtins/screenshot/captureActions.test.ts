import { describe, expect, it, vi } from "vitest";
import { captureShortcut, includeAnnotation, openRecorder } from "./captureActions";
import type { WorkflowCaptureInvoke } from "./workflowCapture";

const key = (value: string, flags: Partial<KeyboardEvent> = {}) => ({
  key: value, metaKey: false, ctrlKey: false, altKey: false,
  shiftKey: false, isComposing: false, repeat: false, ...flags,
});

it("stages only a selected crop on a deliberate shortcut", () => {
  for (const flags of [{ metaKey: true }, { ctrlKey: true }]) {
    expect(captureShortcut(key("j", flags), "annotating", false, false)).toBe("stage");
    expect(captureShortcut(key("j", flags), "selecting", false, false)).toBeNull();
    expect(captureShortcut(key("j", flags), "annotating", true, false)).toBeNull();
    expect(captureShortcut(key("j", { ...flags, repeat: true }), "annotating", false, false)).toBeNull();
  }
});

it("keeps mosaics in every output and keeps report notes independently editable", () => {
  for (const target of ["report", "ocr", "export"] as const) {
    expect(includeAnnotation("mosaic", target)).toBe(true);
  }
  expect(includeAnnotation("arrow", "report")).toBe(true);
  expect(includeAnnotation("text", "report")).toBe(true);
  expect(includeAnnotation("marker", "report")).toBe(false);
  expect(includeAnnotation("boxCallout", "report")).toBe(false);
  expect(includeAnnotation("boxCallout", "export")).toBe(true);
  expect(includeAnnotation("text", "ocr")).toBe(false);
});

describe("screenshot shortcuts", () => {
  it("supports undo and platform redo chords only in the annotation editor", () => {
    for (const flags of [{ ctrlKey: true }, { metaKey: true }]) {
      expect(captureShortcut(key("z", flags), "annotating", false, false)).toBe("undo");
      const redo = key("Z", { ...flags, shiftKey: true });
      expect(captureShortcut(redo, "annotating", false, false)).toBe("redo");
      expect(captureShortcut(redo, "annotating", false, true)).toBe("redo");
      expect(captureShortcut(redo, "selecting", false, false)).toBeNull();
      expect(captureShortcut(redo, "annotating", true, false)).toBeNull();
    }
    expect(captureShortcut(key("y", { ctrlKey: true }), "annotating", false, false)).toBe("redo");
    expect(captureShortcut(key("y", { metaKey: true }), "annotating", false, false)).toBeNull();
  });

  it("requires a selected annotation to edit or delete and ignores repeats and IME input", () => {
    for (const [value, action] of [["Delete", "delete"], ["Backspace", "delete"], ["F2", "edit"]] as const) {
      for (const editing of [true, false]) {
        expect(captureShortcut(key(value), "annotating", false, editing, true)).toBe(action);
        expect(captureShortcut(key(value), "annotating", false, editing, false)).toBeNull();
      }
      for (const flags of [{ repeat: true }, { isComposing: true }, { ctrlKey: true }]) {
        expect(captureShortcut(key(value, flags), "annotating", false, false, true)).toBeNull();
      }
      expect(captureShortcut(key(value), "annotating", true, false, true)).toBeNull();
    }
  });

  it("nudges a selected annotation in an existing image without moving its fixed crop", () => {
    for (const [name, x, y] of [
      ["ArrowUp", 0, -1], ["ArrowDown", 0, 1], ["ArrowLeft", -1, 0], ["ArrowRight", 1, 0],
    ] as const) {
      expect(captureShortcut(key(name), "annotating", false, true, false)).toBeNull();
      expect(captureShortcut(key(name), "annotating", false, true, true)).toEqual({ nudge: { x, y } });
      const fast = key(name, { shiftKey: true, repeat: true });
      expect(captureShortcut(fast, "annotating", false, true, true)).toEqual({ nudge: { x: x * 10, y: y * 10 } });
    }
    expect(captureShortcut(key("d"), "annotating", false, true, true)).toBeNull();
  });

  it("keeps native copy for OCR, ignores input composition and distinguishes colour from image", () => {
    expect(captureShortcut(key("c"), "selecting", false, false)).toBe("color");
    for (const flags of [{ ctrlKey: true }, { metaKey: true }]) {
      expect(captureShortcut(key("c", flags), "annotating", false, false)).toBe("copy");
      expect(captureShortcut(key("c", flags), "annotating", true, false)).toBeNull();
      expect(captureShortcut(key("s", flags), "annotating", false, false)).toBe("save");
      expect(captureShortcut(key("a", flags), "annotating", false, false)).toBeNull();
    }
    expect(captureShortcut(key("Enter", { isComposing: true }), "annotating", false, false)).toBeNull();
    expect(captureShortcut(key("Escape"), "annotating", true, false)).toBe("cancel");
  });

  it("limits recapture to selection and keeps existing images fixed", () => {
    expect(captureShortcut(key(" "), "selecting", false, false)).toBe("recapture");
    expect(captureShortcut(key(" "), "annotating", false, false)).toBeNull();
    expect(captureShortcut(key("d"), "annotating", false, false)).toBe("reselect");
    for (const value of ["d", "ArrowDown", "f"]) {
      expect(captureShortcut(key(value), "annotating", false, true)).toBeNull();
    }
    expect(captureShortcut(key("ArrowUp", { repeat: true, shiftKey: true }), "annotating", false, false))
      .toEqual({ nudge: { x: 0, y: -10 } });
    expect(captureShortcut(key("Enter", { repeat: true }), "annotating", false, false)).toBeNull();
  });
});

describe("screenshot to recorder handoff", () => {
  const overlay = () => ({
    hide: vi.fn().mockResolvedValue(undefined),
    show: vi.fn().mockResolvedValue(undefined),
    setFocus: vi.fn().mockResolvedValue(undefined),
  });

  it("waits for the overlay to hide before opening the recorder", async () => {
    const window = overlay();
    const invoke = vi.fn().mockResolvedValue(null);
    await openRecorder(window, invoke);
    expect(invoke.mock.calls).toEqual([["get_active_screenshot_workflow_request"], ["toggle_screenrecord_window"]]);
    expect(window.hide.mock.invocationCallOrder[0]).toBeLessThan(invoke.mock.invocationCallOrder[1]);
    expect(window.show).not.toHaveBeenCalled();
  });

  it("preserves a workflow that arrived while the screenshot was visible", async () => {
    const window = overlay();
    const invoke = vi.fn().mockResolvedValue({ requestId: "pending", copyToClipboard: false });
    await expect(openRecorder(window, invoke)).rejects.toThrow("工作流");
    expect(window.hide).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("returns focus to the current screenshot if the recorder fails", async () => {
    const window = overlay();
    const invoke = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("unavailable")) as WorkflowCaptureInvoke;
    await expect(openRecorder(window, invoke)).rejects.toThrow("unavailable");
    expect(window.show).toHaveBeenCalledOnce();
    expect(window.setFocus).toHaveBeenCalledOnce();
  });
});
