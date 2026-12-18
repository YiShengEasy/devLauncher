const $ = id => document.getElementById(id);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

export function controls(send, t) {
  const stage = $("stage"), canvas = $("screen"), text = $("text");
  let ready = false, mac = false, dragging = false;
  let zoom = 1, left = 0, top = 0, width = 0, height = 0;
  let move, raf, pressTimer, cursorTimer, touch, pinch;
  let remainderX = 0, remainderY = 0;
  const touches = new Map();
  const fingers = new Map();
  const pointer = $("pointer");
  let padPosition = { x: .5, y: .5 }, padTap = false, padButton = null;

  function explain() {
    $("tip").textContent = dragging ? t("单指拖拽远程对象 · 再点拖拽退出", "Drag with one finger. Tap Drag again to stop.")
      : zoom > 1 ? t("滑动平移 · 双指缩放 · 长按右键", "Pan · Pinch to zoom · Hold to right-click")
      : t("轻点单击 · 长按右键 · 滑动滚屏 · 双指缩放", "Tap to click · Hold to right-click · Swipe to scroll · Pinch to zoom");
    $("scale").querySelector("span").textContent = zoom > 1 ? t("适应", "Fit") : t("放大", "Zoom");
    $("drag").setAttribute("aria-pressed", String(dragging));
  }

  function layout() {
    const sw = stage.clientWidth, sh = stage.clientHeight;
    const fit = Math.min(sw / canvas.width, sh / canvas.height);
    width = canvas.width * fit * zoom;
    height = canvas.height * fit * zoom;
    left = width > sw ? clamp(left, sw - width, 0) : (sw - width) / 2;
    top = height > sh ? clamp(top, sh - height, 0) : (sh - height) / 2;
    Object.assign(canvas.style, { width: width + "px", height: height + "px",
      left: left + "px", top: top + "px" });
    $("cursor").hidden = true;
    pointer.setAttribute("hidden", "");
    explain();
  }
  new ResizeObserver(layout).observe(stage);

  function togglePanel(open) {
    $("desk").classList.toggle("typing", open);
    $("panel").hidden = !open;
    $("keyboard").setAttribute("aria-pressed", String(open));
    if (open) text.focus();
    else if (ready) canvas.focus({ preventScroll: true });
  }
  $("keyboard").onclick = () => togglePanel($("panel").hidden);
  $("scale").onclick = () => {
    zoom = zoom > 1 ? 1 : 2;
    left = (stage.clientWidth - width * zoom) / 2;
    top = (stage.clientHeight - height * zoom) / 2;
    layout();
    canvas.focus();
  };
  $("drag").onclick = () => { dragging = !dragging; explain(); canvas.focus(); };

  function position(event) {
    const rect = stage.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }
  function normalized(point) {
    return { x: clamp((point.x - left) / width, 0, 1), y: clamp((point.y - top) / height, 0, 1) };
  }
  function mark(p) {
    const cursor = $("cursor");
    cursor.hidden = false;
    cursor.style.left = p.x + "px";
    cursor.style.top = p.y + "px";
    clearTimeout(cursorTimer);
    cursorTimer = setTimeout(() => { cursor.hidden = true; }, 600);
  }
  function mouse(type, p, button = 0) {
    if (!ready) return;
    padPosition = normalized(p);
    if (type === "mousemove") {
      move = p;
      if (!raf) raf = requestAnimationFrame(() => {
        raf = 0;
        if (move && ready) send({ type, ...normalized(move) });
        move = null;
      });
    } else {
      move = null;
      send({ type, ...normalized(p), button });
    }
  }
  function wheel(p, x, y) {
    remainderX += x;
    remainderY += y;
    const dx = Math.trunc(remainderX), dy = Math.trunc(remainderY);
    remainderX -= dx;
    remainderY -= dy;
    if (dx || dy) send({ type: "wheel", ...normalized(p), dx, dy });
  }
  canvas.addEventListener("wheel", e => {
    e.preventDefault();
    if (!ready) return;
    const unit = e.deltaMode === 0 ? 1 / 60 : e.deltaMode === 1 ? 1 : 10;
    wheel(position(e), e.deltaX * unit, e.deltaY * unit);
  }, { passive: false });
  canvas.oncontextmenu = e => e.preventDefault();

  function padPoint() {
    return { x: left + padPosition.x * width, y: top + padPosition.y * height };
  }
  function showPointer() {
    const p = padPoint();
    pointer.removeAttribute("hidden");
    pointer.style.left = p.x + "px";
    pointer.style.top = p.y + "px";
    return p;
  }
  const surface = $("surface");
  $("pad").oncontextmenu = e => e.preventDefault();
  surface.onpointerdown = e => {
    if (!ready) return;
    e.preventDefault();
    canvas.focus({ preventScroll: true });
    surface.setPointerCapture(e.pointerId);
    fingers.set(e.pointerId, position(e));
    padTap = fingers.size === 1 && padButton === null;
    showPointer();
  };
  surface.onpointermove = e => {
    const last = fingers.get(e.pointerId);
    if (!last) return;
    const p = position(e);
    if (padTap && distance(p, last) < 3) return;
    padTap = false;
    fingers.set(e.pointerId, p);
    const dx = p.x - last.x, dy = p.y - last.y;
    if (fingers.size > 1) {
      wheel(padPoint(), -dx / 48, -dy / 48);
      return;
    }
    // Slow strokes allow precise selection. A flick traverses the whole screen.
    const speed = Math.min(1.8, .35 + distance(p, last) * .09);
    padPosition.x = clamp(padPosition.x + dx * speed / stage.clientWidth, 0, 1);
    padPosition.y = clamp(padPosition.y + dy * speed / stage.clientWidth * width / height, 0, 1);
    if (zoom > 1) {
      const point = padPoint();
      left += clamp(point.x, 12, stage.clientWidth - 12) - point.x;
      top += clamp(point.y, 12, stage.clientHeight - 12) - point.y;
      layout();
    }
    mouse("mousemove", showPointer());
  };
  surface.onpointerup = e => {
    if (fingers.delete(e.pointerId) && padTap) {
      mouse("mousedown", showPointer());
      mouse("mouseup", padPoint());
    }
    padTap = false;
  };
  for (const button of document.querySelectorAll("[data-button]")) {
    button.onpointerdown = e => {
      if (!ready || padButton !== null) return;
      e.preventDefault();
      button.setPointerCapture(e.pointerId);
      padTap = false;
      padButton = e.pointerId;
      mouse("mousedown", showPointer(), Number(button.dataset.button));
    };
    button.onpointerup = e => {
      if (padButton !== e.pointerId) return;
      padButton = null;
      mouse("mouseup", padPoint(), Number(button.dataset.button));
    };
  }

  function pair() {
    const [a, b] = touches.values();
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.max(1, distance(a, b)) };
  }

  stage.onpointerdown = e => {
    if (!ready || (e.target !== canvas && !touches.size)) return;
    e.preventDefault();
    canvas.focus({ preventScroll: true });
    pointer.setAttribute("hidden", "");
    stage.setPointerCapture(e.pointerId);
    const p = position(e);
    if (e.pointerType !== "touch") {
      mouse("mousedown", p, e.button);
      return;
    }
    touches.set(e.pointerId, p);
    clearTimeout(pressTimer);
    if (touches.size > 1) {
      if (touch?.held) mouse("mouseup", touch.last);
      touch = null;
      const center = pair();
      pinch = { ...center, zoom, anchor: normalized(center) };
      return;
    }
    touch = { start: p, last: p, moved: false, held: false, right: false };
    pressTimer = setTimeout(() => {
      if (!touch || touch.moved || dragging) return;
      touch.right = true;
      mark(p);
      mouse("mousedown", p, 2);
      mouse("mouseup", p, 2);
    }, 520);
  };
  stage.onpointermove = e => {
    if (!ready) return;
    const p = position(e);
    if (e.pointerType !== "touch") {
      if (e.target === canvas || stage.hasPointerCapture(e.pointerId)) {
        if (zoom > 1 && !e.buttons) {
          // Reveal the edges of a magnified desktop without requiring a touch screen.
          left = Math.min(0, stage.clientWidth - width) * p.x / stage.clientWidth;
          top = Math.min(0, stage.clientHeight - height) * p.y / stage.clientHeight;
          layout();
        }
        mouse("mousemove", p);
      }
      return;
    }
    if (!touches.has(e.pointerId)) return;
    touches.set(e.pointerId, p);
    if (pinch && touches.size >= 2) {
      const center = pair();
      const next = clamp(pinch.zoom * center.d / pinch.d, 1, 5);
      left = center.x - pinch.anchor.x * width * next / zoom;
      top = center.y - pinch.anchor.y * height * next / zoom;
      zoom = next;
      layout();
      return;
    }
    if (!touch || touch.right || (!touch.moved && distance(touch.start, p) < 7)) return;
    clearTimeout(pressTimer);
    touch.moved = true;
    const dx = p.x - touch.last.x, dy = p.y - touch.last.y;
    if (dragging) {
      if (!touch.held) mouse("mousedown", touch.start);
      touch.held = true;
      mouse("mousemove", p);
      mark(p);
    } else if (zoom > 1) {
      left += dx;
      top += dy;
      layout();
    } else {
      wheel(touch.start, -dx / 26, -dy / 26);
    }
    touch.last = p;
  };
  stage.onpointerup = e => {
    const p = position(e);
    if (e.pointerType !== "touch") {
      if (stage.hasPointerCapture(e.pointerId)) mouse("mouseup", p, e.button);
      return;
    }
    clearTimeout(pressTimer);
    if (!touches.delete(e.pointerId)) return;
    if (touch?.held) mouse("mouseup", p);
    else if (touch && !touch.moved && !touch.right) {
      mark(p);
      mouse("mousedown", p);
      mouse("mouseup", p);
    }
    touch = null;
    if (touches.size < 2) pinch = null;
  };

  function release() {
    clearTimeout(pressTimer);
    move = touch = pinch = null;
    touches.clear();
    fingers.clear();
    padButton = null;
    padTap = false;
    remainderX = remainderY = 0;
    if (ready) send({ type: "release" });
  }
  stage.onpointercancel = release;
  $("pad").onpointercancel = release;
  window.addEventListener("blur", release);
  canvas.addEventListener("blur", release);
  for (const type of ["keydown", "keyup"]) {
    canvas.addEventListener(type, e => {
      if (!ready || e.isComposing) return;
      e.preventDefault();
      send({ type, key: e.key, code: e.code });
    });
  }
  function keyPress(key, combo = false) {
    const modifier = mac ? "Meta" : "Control";
    if (combo) send({ type: "keydown", key: modifier });
    send({ type: "keydown", key });
    send({ type: "keyup", key });
    if (combo) send({ type: "keyup", key: modifier });
  }
  $("shortcuts").onpointerdown = e => e.preventDefault();
  $("shortcuts").onclick = e => {
    const { key, combo } = e.target.dataset;
    if (key || combo) keyPress(key || combo, !!combo);
  };
  $("typing").onsubmit = e => {
    e.preventDefault();
    const chars = Array.from(text.value);
    if (!chars.length) keyPress("Enter");
    for (let i = 0; i < chars.length; i += 1000) {
      send({ type: "text", text: chars.slice(i, i + 1000).join("") });
    }
    text.value = "";
    text.focus();
  };
  return {
    start(isMac) {
      ready = true;
      mac = isMac;
      layout();
      canvas.focus({ preventScroll: true });
    },
    layout,
    reset() {
      release();
      ready = dragging = false;
      zoom = 1;
      padPosition = { x: .5, y: .5 };
      text.value = "";
      togglePanel(false);
      $("cursor").hidden = true;
    },
  };
}
