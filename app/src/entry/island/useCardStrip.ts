import { useCallback, useLayoutEffect, useRef, useState } from "react";

// Wheel input goes straight to the native scroll view. Only arrow clicks move
// by a group, aligned to real card positions even after a partial swipe.
export function groupTarget(left: number, width: number, pitch: number, direction: number) {
  const count = Math.max(1, Math.round(width / pitch));
  return Math.max(0, Math.round(left / pitch) + direction * count) * pitch;
}

export function useCardStrip(length: number) {
  const strip = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ prev: false, next: false });
  const update = useCallback(() => {
    const el = strip.current;
    if (!el) return;
    const max = el.scrollWidth - el.clientWidth;
    const prev = el.scrollLeft > 1;
    const next = el.scrollLeft < max - 1;
    setEdges(old => old.prev === prev && old.next === next ? old : { prev, next });
  }, []);

  useLayoutEffect(() => {
    const el = strip.current;
    if (!el) return;
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [length, update]);

  function scroll(direction: number) {
    const el = strip.current;
    if (!el || el.children.length < 2) return;
    const pitch = el.children[1].getBoundingClientRect().left - el.children[0].getBoundingClientRect().left;
    if (pitch <= 0) return;
    el.scrollTo({
      left: groupTarget(el.scrollLeft, el.clientWidth, pitch, direction),
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
    });
  }
  return { strip, edges, update, scroll };
}
