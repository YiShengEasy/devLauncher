import { useCallback, useEffect, useRef, useState } from "react";
import type { Point } from "./canvasModel";

type Camera = Point & { zoom: number };

export function scaleAt(camera: Camera, factor: number, anchor: Point): Camera {
  const zoom = Math.min(64, Math.max(0.01, camera.zoom * factor));
  const ratio = zoom / camera.zoom;
  return { zoom, x: anchor.x - (anchor.x - camera.x) * ratio, y: anchor.y - (anchor.y - camera.y) * ratio };
}

export function useCanvasCamera(initial: Camera = { zoom: 1, x: 0, y: 0 }) {
  const viewport = useRef<HTMLDivElement>(null);
  const [camera, setCamera] = useState<Camera>(initial);
  const scale = useCallback((factor: number) => {
    const view = viewport.current;
    if (view) setCamera((c) => scaleAt(c, factor, { x: view.clientWidth / 2, y: view.clientHeight / 2 }));
  }, []);
  useEffect(() => {
    const view = viewport.current;
    if (!view) return;
    let gestureScale = 0;
    function scaleFromPointer(factor: number, x: number, y: number) {
      const rect = view!.getBoundingClientRect();
      setCamera((c) => scaleAt(c, factor, { x: x - rect.left, y: y - rect.top }));
    }
    function wheel(e: WheelEvent) {
      e.preventDefault();
      if (gestureScale) return;
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? view!.clientHeight : 1;
      if (e.deltaY) {
        const speed = e.ctrlKey || e.metaKey ? 0.008 : 0.002;
        scaleFromPointer(Math.exp(-e.deltaY * unit * speed), e.clientX, e.clientY);
      } else if (e.deltaX) {
        setCamera((c) => ({ ...c, x: c.x - e.deltaX * unit }));
      }
    }
    // macOS WebKit delivers native trackpad pinches as gesture events.
    function gesture(e: Event) {
      e.preventDefault();
      const g = e as MouseEvent & { scale: number };
      if (e.type === "gestureend") gestureScale = 0;
      else if (e.type === "gesturestart") gestureScale = g.scale || 1;
      else if (gestureScale && g.scale > 0) {
        scaleFromPointer(g.scale / gestureScale, g.clientX, g.clientY);
        gestureScale = g.scale;
      }
    }
    view.addEventListener("wheel", wheel, { passive: false });
    const gestures = ["gesturestart", "gesturechange", "gestureend"];
    gestures.forEach((name) => view.addEventListener(name, gesture, { passive: false }));
    return () => {
      view.removeEventListener("wheel", wheel);
      gestures.forEach((name) => view.removeEventListener(name, gesture));
    };
  }, []);
  return { camera, setCamera, viewport, scale };
}
