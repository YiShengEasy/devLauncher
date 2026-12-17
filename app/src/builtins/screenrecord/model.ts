export type Display = {
  id: string; name: string; primary: boolean; x: number; y: number; width: number; height: number;
  layoutWidth?: number; layoutHeight?: number;
};

export type Recording = {
  phase: "idle" | "starting" | "recording" | "stopping" | "saved" | "error" | "unsupported";
  displayId: string | null; elapsedMs: number; path: string | null; error: string | null;
};

export function clock(ms: number) {
  const s = Math.floor(Math.max(0, ms) / 1000);
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60]
    .map(value => String(value).padStart(2, "0")).join(":");
}

// A disconnected display must never silently turn into a recording of another one.
export function chooseDisplay(displays: Display[], selected: string | undefined) {
  if (selected !== undefined) return displays.find(d => d.id === selected);
  return displays.find(d => d.primary) ?? displays[0];
}

export function displayLayout(displays: Display[]) {
  if (!displays.length) return [];
  // macOS reports the desktop origin in points. Keep pixel dimensions for labels.
  const boxes = displays.map(d => ({
    x: d.x, y: d.y, width: d.layoutWidth ?? d.width, height: d.layoutHeight ?? d.height,
  }));
  const left = Math.min(...boxes.map(d => d.x));
  const top = Math.min(...boxes.map(d => d.y));
  const width = Math.max(...boxes.map(d => d.x + d.width)) - left;
  const height = Math.max(...boxes.map(d => d.y + d.height)) - top;
  const scale = Math.min(360 / Math.max(width, 1), 112 / Math.max(height, 1));
  return boxes.map(d => ({
    left: 180 + (d.x - left - width / 2) * scale + 2.5,
    top: 56 + (d.y - top - height / 2) * scale + 2.5,
    width: Math.max(d.width * scale - 5, 18),
    height: Math.max(d.height * scale - 5, 18),
  }));
}
