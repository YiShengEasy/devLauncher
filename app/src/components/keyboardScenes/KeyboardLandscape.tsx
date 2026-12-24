import { useEffect, useRef } from "react";
import type { ThemeConfig } from "@/types/actions";
import { createInkLandscape } from "./InkLandscape";
import { createInkBloom } from "./InkBloom";
import "./landscape.css";

type Bloom = { x: number; y: number; start: number; draw: ReturnType<typeof createInkBloom> };

export function KeyboardLandscape({ theme }: { theme: ThemeConfig }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const light = theme.keyboardSkin === "silver";
  const settings = useRef(theme);
  useEffect(() => { settings.current = theme; }, [theme]);

  useEffect(() => {
    const node = canvas.current!;
    const shell = node.parentElement!;
    const ctx = node.getContext("2d");
    if (!ctx) return;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    const ratio = Math.min(devicePixelRatio, 2);
    const landscape = createInkLandscape(light, ratio);
    const blooms: Bloom[] = [];
    let width = 0, height = 0, frame = 0, last = 0, time = 0, clock = 0;
    let pointer: { x: number; y: number } | undefined;

    function render() {
      if (!ctx || !width || !height) return;
      if (!settings.current.sceneInteraction || reduced.matches) {
        pointer = undefined;
        blooms.length = 0;
      }
      landscape(ctx, width, height, time, pointer);
      while (blooms.length && clock - blooms[0].start >= 1.6) blooms.shift();
      for (const b of blooms) b.draw(ctx, b.x, b.y, clock - b.start);
    }
    function tick(now: number) {
      if (document.hidden || reduced.matches) return;
      if (now - last >= 1000 / (pointer || blooms.length ? 50 : 25) - 1) {
        const dt = Math.min(.08, (now - last) / 1000);
        last = now;
        time += dt * settings.current.sceneSpeed / 100;
        clock += dt;
        render();
      }
      frame = requestAnimationFrame(tick);
    }
    function restart() {
      cancelAnimationFrame(frame);
      if (document.hidden || !width || !height) return;
      last = performance.now();
      render();
      if (!reduced.matches) frame = requestAnimationFrame(tick);
    }
    const resize = new ResizeObserver(() => {
      width = node.clientWidth;
      height = node.clientHeight;
      node.width = Math.round(width * ratio);
      node.height = Math.round(height * ratio);
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      restart();
    });
    function leave() { pointer = undefined; }
    function move(event: PointerEvent) {
      if (!settings.current.sceneInteraction || reduced.matches) return;
      const r = node.getBoundingClientRect();
      if (!r.width || !r.height) return;
      pointer = { x: (event.clientX - r.left) * width / r.width, y: (event.clientY - r.top) * height / r.height };
    }
    function splash(event: Event) {
      if (!settings.current.sceneInteraction || reduced.matches || !width || !height) return;
      let point;
      if (event instanceof PointerEvent) {
        if (event.button !== 0) return;
        move(event);
        point = pointer;
      } else if (event.target instanceof HTMLElement) {
        const r = node.getBoundingClientRect(), key = event.target.getBoundingClientRect();
        point = { x: (key.left + key.width / 2 - r.left) * width / r.width,
          y: (key.top + key.height / 2 - r.top) * height / r.height };
      }
      if (!point) return;
      if (blooms.length >= 5) blooms.shift();
      blooms.push({ ...point, start: clock, draw: createInkBloom(light) });
    }
    resize.observe(node);
    shell.addEventListener("pointermove", move, true);
    shell.addEventListener("pointerdown", splash, true);
    shell.addEventListener("keyboard-ink", splash);
    shell.addEventListener("pointerleave", leave);
    window.addEventListener("blur", leave);
    document.addEventListener("visibilitychange", restart);
    reduced.addEventListener("change", restart);
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      shell.removeEventListener("pointermove", move, true);
      shell.removeEventListener("pointerdown", splash, true);
      shell.removeEventListener("keyboard-ink", splash);
      shell.removeEventListener("pointerleave", leave);
      window.removeEventListener("blur", leave);
      document.removeEventListener("visibilitychange", restart);
      reduced.removeEventListener("change", restart);
    };
  }, [light]);

  return <canvas className="keyboard-landscape" aria-hidden="true" ref={canvas}
    style={{ opacity: theme.sceneOpacity / 100 }} />;
}
