// Positions and thresholds use CSS pixels. A chord ends at its first lift:
// remaining fingers cannot accidentally click or move the pointer.
export function trackpad({ move, click, drag, scroll, gesture, haptic = () => {} }) {
  const points = new Map();
  let mode = "idle", start, last, began, chord, hold, frame;
  let vx = 0, vy = 0, lastScroll;

  function sample() {
    let x = 0, y = 0;
    for (const p of points.values()) { x += p.x; y += p.y; }
    x /= points.size;
    y /= points.size;
    let span = 0;
    if (points.size > 1) {
      for (const p of points.values()) span += Math.hypot(p.x - x, p.y - y);
    }
    return { x, y, span: 2 * span / points.size };
  }

  function stopMomentum() {
    if (frame != null) cancelAnimationFrame(frame);
    frame = null;
    vx = vy = 0;
  }

  function coast(now) {
    if (now - lastScroll > 70 || Math.hypot(vx, vy) < .15 ||
        typeof requestAnimationFrame !== "function") return;
    let previous = now;
    function tick() {
      frame = null;
      const time = performance.now(), dt = time - previous;
      previous = time;
      if (dt > 80) return;
      const damping = Math.exp(-dt / 150);
      scroll(vx * 150 * (1 - damping), vy * 150 * (1 - damping));
      vx *= damping;
      vy *= damping;
      if (Math.hypot(vx, vy) > .04) frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
  }

  function end() {
    clearTimeout(hold);
    if (mode === "drag") drag(false);
    mode = "ended";
  }

  function down(id, x, y) {
    if (points.has(id)) return;
    const now = performance.now();
    if (!points.size) {
      stopMomentum();
      began = now;
      mode = "pending";
    }
    points.set(id, { x, y, ox: x, oy: y });
    clearTimeout(hold);
    if (mode !== "pending" || points.size > 4 || now - began > 240) return end();
    start = last = sample();
    chord = lastScroll = now;
    if (points.size === 3) {
      hold = setTimeout(() => {
        if (mode !== "pending" || points.size !== 3) return;
        mode = "drag";
        last = sample();
        drag(true);
        haptic();
      }, 300);
    }
  }

  function fire(name) {
    end();
    gesture(name);
    haptic();
  }

  function pan(p, now) {
    const dx = p.x - last.x, dy = p.y - last.y;
    // Two fingers typically report one event each during a single display frame.
    const dt = Math.max(8, now - lastScroll);
    vx = .55 * vx + .45 * Math.max(-2, Math.min(2, dx / dt));
    vy = .55 * vy + .45 * Math.max(-2, Math.min(2, dy / dt));
    lastScroll = now;
    last = p;
    mode = "scroll";
    scroll(dx, dy);
  }

  function update(id, x, y) {
    const finger = points.get(id);
    if (!finger || mode === "ended") return;
    finger.x = x;
    finger.y = y;
    const p = sample(), now = performance.now();
    const dx = p.x - start.x, dy = p.y - start.y;
    const distance = Math.hypot(dx, dy), span = p.span - start.span;
    if (mode === "scroll") return pan(p, now);
    if (points.size === 1 || mode === "drag") {
      if (mode === "pending" && distance < 3) return;
      if (mode !== "drag") mode = "pointer";
      move(p.x - last.x, p.y - last.y);
      last = p;
      return;
    }
    if (points.size === 4) {
      if (span > Math.max(38, start.span * .25) && span > distance * 2 &&
          [...points.values()].every(f => Math.hypot(f.x-f.ox, f.y-f.oy) > 8)) fire("desktop");
      return;
    }
    if (points.size === 3) {
      if (Math.hypot(x - finger.ox, y - finger.oy) > 7) clearTimeout(hold);
      if (now - chord > 500 || distance < 42) return;
      const horizontal = Math.abs(dx) > Math.abs(dy);
      const primary = horizontal ? dx : dy, other = horizontal ? dy : dx;
      if (Math.abs(primary) < Math.abs(other) * 1.4) return;
      for (const f of points.values()) {
        if ((horizontal ? f.x - f.ox : f.y - f.oy) * Math.sign(primary) < 18) return;
      }
      fire(horizontal ? dx < 0 ? "left" : "right" : dy < 0 ? "mission" : "windows");
      return;
    }

    // Wait for both contacts before deciding between a pinch and parallel
    // motion. Otherwise the first event of a fast swipe looks like a pinch.
    const [a, b] = points.values();
    const ax = a.x - a.ox, ay = a.y - a.oy, bx = b.x - b.ox, by = b.y - b.oy;
    if (mode !== "pinch" && Math.min(Math.hypot(ax, ay), Math.hypot(bx, by)) < 3) return;
    if (mode === "pinch" || (Math.abs(span) > 14 && Math.abs(span) > distance * 1.4 && ax*bx + ay*by <= 0)) {
      mode = "pinch";
      if (Math.abs(p.span - last.span) >= 24) {
        gesture(p.span > last.span ? "zoomIn" : "zoomOut");
        last = p;
        haptic();
      }
      return;
    }
    if (distance < 6 || ax*bx + ay*by <= 0) return;
    const elapsed = now - chord;
    if (Math.abs(dx) > 2.5 * Math.abs(dy) && elapsed < 180) {
      if (Math.abs(dx) >= 65 && Math.min(Math.abs(ax), Math.abs(bx)) >= 48 &&
          Math.abs(dx) >= elapsed * .5) fire(dx > 0 ? "back" : "forward");
      return;
    }
    pan(p, now);
  }

  function up(id) {
    if (!points.has(id)) return;
    const now = performance.now();
    if (mode === "pending" && points.size <= 2) {
      const tapped = now - began < 320 &&
        [...points.values()].every(p => Math.hypot(p.x - p.ox, p.y - p.oy) < 6);
      if (tapped) {
        click(points.size === 1 ? 0 : 2);
        haptic();
      } else if (points.size === 2) {
        const p = sample(), dx = p.x - start.x;
        if (Math.abs(dx) >= 6 && Math.abs(p.span - start.span) < 12) scroll(dx, p.y - start.y);
      }
    }
    if (mode === "scroll") coast(now);
    end();
    points.delete(id);
  }

  function cancel() {
    end();
    points.clear();
    stopMomentum();
  }
  return { down, move: update, up, cancel };
}

// Track velocity in CSS pixels per millisecond so the same stroke has similar
// travel at 60 and 120 Hz. Dividing by zoom preserves precision on small targets.
export function pointerStep(dx, dy, elapsed, width, aspect, speed, zoom) {
  const velocity = Math.hypot(dx, dy) / Math.max(4, Math.min(80, elapsed));
  const phase = Math.max(0, Math.min(1, (velocity - .1) / 1.05));
  const gain = .30 + 1.5 * phase * phase * (3 - 2 * phase);
  const unit = gain * speed / (100 * Math.max(1, width) * Math.max(1, zoom));
  return { x: dx * unit, y: dy * unit * aspect };
}

// Only pan when the hotspot crosses the inset. Clamp at the monitor edges.
export function followOffset(offset, position, content, viewport) {
  if (content <= viewport) return (viewport - content) / 2;
  const inset = Math.min(52, viewport * .16);
  const point = offset + position * content;
  const delta = Math.max(inset, Math.min(viewport - inset, point)) - point;
  return Math.max(viewport - content, Math.min(0, offset + delta));
}
