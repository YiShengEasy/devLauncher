import { trackpad } from "./gestures.js";
const $ = id => document.getElementById(id);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

export function controls(send, t, display) {
  const stage = $("stage"), canvas = $("screen"), text = $("text");
  let ready = false, mac = false, dragging = false;
  let zoom = 1, left = 0, top = 0, width = 0, height = 0;
  let move, raf, pressTimer, cursorTimer, touch, pinch;
  let remainderX = 0, remainderY = 0;
  const touches = new Map();
  let pure = false, ratio = 16 / 10, pendingPad, padFrame, feedbackTimer;
  const mods = new Set();
  const speed = $("sensitivity"), vibrate = $("vibrate");
  try {
    speed.value = localStorage.getItem("pad.speed") || "100";
    vibrate.checked = localStorage.getItem("pad.vibrate") !== "off";
  } catch { /* Private browsing */ }
  $("haptics").hidden = !navigator.vibrate;
  const feedback = value => {
    $("feedback").textContent = value;
    clearTimeout(feedbackTimer);
    feedbackTimer = setTimeout(() => { $("feedback").textContent = ""; }, 800);
  };
  speed.oninput = () => { $("speed").value = speed.value + "%"; };
  speed.oninput();
  speed.onchange = vibrate.onchange = () => {
    try {
      localStorage.setItem("pad.speed", speed.value);
      localStorage.setItem("pad.vibrate", vibrate.checked ? "on" : "off");
    } catch { /* Preferences remain active for this tab. */ }
  };
  $("preferences").onclick = () => {
    release();
    togglePanel(false);
    $("options").showModal();
  };
  const pointer = $("pointer");
  let padPosition = { x: .5, y: .5 }, padButton = null;

  function explain() {
    $("tip").textContent = dragging ? t("单指拖拽远程对象 · 再点拖拽退出", "Drag with one finger. Tap Drag again to stop.")
      : zoom > 1 ? t("滑动平移 · 双指缩放 · 长按右键", "Pan · Pinch to zoom · Hold to right-click")
      : t("轻点单击 · 长按右键 · 滑动滚屏 · 双指缩放", "Tap to click · Hold to right-click · Swipe to scroll · Pinch to zoom");
    $("scale").querySelector("span").textContent = zoom > 1 ? t("适应", "Fit") : t("放大", "Zoom");
    $("scale").setAttribute("aria-pressed", String(zoom > 1));
    $("drag").setAttribute("aria-pressed", String(dragging));
    for (const button of document.querySelectorAll("[data-control]")) {
      button.setAttribute("aria-pressed", $(button.dataset.control).getAttribute("aria-pressed") || "false");
    }
  }

  const desk = $("desk"), area = $("workarea"), splitter = $("splitter");
  const portrait = matchMedia("(pointer: coarse) and (orientation: portrait) and (min-height: 430px)");
  const landscape = matchMedia("(pointer: coarse) and (orientation: landscape) and (min-width: 480px) and (min-height: 250px)");
  const shares = { portrait: null, landscape: null };
  const splitKey = "devlauncher.viewer.split.v1";
  try {
    const saved = JSON.parse(localStorage.getItem(splitKey));
    for (const key of Object.keys(shares)) {
      if (Number.isFinite(saved?.[key])) shares[key] = saved[key];
    }
  } catch { /* Private browsing */ }
  let resizing, lastTap = 0, autoFill = true, previousWidth = 0, previousHeight = 0;
  function saveSplit() {
    try { localStorage.setItem(splitKey, JSON.stringify(shares)); } catch { /* Tab only */ }
  }
  function updateSplit() {
    const side = landscape.matches;
    const enabled = (portrait.matches || side) && !pure &&
      !desk.classList.contains("typing") && !desk.classList.contains("immersive");
    desk.classList.toggle("split", enabled);
    desk.classList.toggle("side", side);
    const key = side ? "landscape" : "portrait";
    const size = side ? area.clientWidth : area.clientHeight;
    const min = side ? 42 : 20;
    const max = size ? clamp(100 * (1 - (side ? 185 : 164) / size), min, side ? 78 : 72) : 72;
    // Fit the entire monitor first. A manual split can enlarge it around the pointer.
    const fit = side ? area.clientHeight * ratio : area.clientWidth / ratio;
    const natural = size ? Math.ceil(fit) * 100 / size : side ? 67 : 43;
    const naturalShare = side ? clamp(natural, 61, 72) : natural;
    const share = clamp(shares[key] ?? naturalShare, min, max);
    area.style.setProperty("--screen-share", share + "%");
    splitter.setAttribute("aria-orientation", side ? "vertical" : "horizontal");
    splitter.setAttribute("aria-valuemin", min);
    splitter.setAttribute("aria-valuemax", Math.round(max));
    splitter.setAttribute("aria-valuenow", Math.round(share));
  }
  function resizeTo(value) {
    const side = landscape.matches;
    const key = side ? "landscape" : "portrait";
    shares[key] = clamp(Math.round(value), Number(splitter.getAttribute("aria-valuemin")),
      Number(splitter.getAttribute("aria-valuemax")));
    autoFill = true;
    updateSplit();
  }
  function resetSplit() {
    shares[landscape.matches ? "landscape" : "portrait"] = null;
    autoFill = true;
    updateSplit();
    layout();
    saveSplit();
  }
  for (const query of [portrait, landscape]) query.addEventListener("change", updateSplit);
  new ResizeObserver(updateSplit).observe(area);
  updateSplit();
  splitter.onpointerdown = e => {
    if (resizing || e.button !== 0) return;
    e.preventDefault();
    release();
    splitter.setPointerCapture(e.pointerId);
    const side = landscape.matches;
    resizing = { id: e.pointerId, side, origin: side ? e.clientX : e.clientY,
      start: side ? stage.clientWidth : stage.clientHeight };
  };
  splitter.onpointermove = e => {
    if (resizing?.id !== e.pointerId || resizing.side !== landscape.matches) return;
    const { side, origin, start } = resizing;
    const delta = (side ? e.clientX : e.clientY) - origin;
    if (!resizing.moved && Math.abs(delta) < 3) return;
    resizing.moved = true;
    resizeTo(100 * (start + delta) / (side ? area.clientWidth : area.clientHeight));
  };
  splitter.onpointerup = e => {
    if (resizing?.id !== e.pointerId) return;
    if (resizing.moved) { lastTap = 0; saveSplit(); }
    else if (lastTap && e.timeStamp - lastTap < 360) { lastTap = 0; resetSplit(); }
    else lastTap = e.timeStamp;
  };
  splitter.onlostpointercapture = () => { resizing = null; };
  splitter.onkeydown = e => {
    if (e.key === "Home" || e.key === "Enter") { e.preventDefault(); resetSplit(); return; }
    const step = { ArrowUp: -4, ArrowLeft: -4, ArrowDown: 4, ArrowRight: 4 }[e.key];
    if (!step) return;
    e.preventDefault();
    resizeTo(Number(splitter.getAttribute("aria-valuenow")) + step);
    saveSplit();
  };

  function layout() {
    const sw = stage.clientWidth, sh = stage.clientHeight;
    if (!sw || !sh) return;
    const fit = Math.min(sw / canvas.width, sh / canvas.height);
    // A user-adjusted portrait divider can zoom in. Leave auto-fit uncropped.
    if (autoFill) {
      const next = shares.portrait !== null && portrait.matches && desk.classList.contains("split")
        ? clamp(sh / (canvas.height * fit), 1, 2.5) : 1;
      if (next !== zoom || previousWidth !== sw || previousHeight !== sh) {
        left = sw / 2 - padPosition.x * canvas.width * fit * next;
        top = sh / 2 - padPosition.y * canvas.height * fit * next;
      }
      zoom = next;
    }
    previousWidth = sw;
    previousHeight = sh;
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
    updateSplit();
    $("keyboard").setAttribute("aria-pressed", String(open));
    explain();
    if (open) text.focus();
    else {
      text.blur();
      clearModifiers();
      $("desk").style.height = "";
      if (ready && !pure) canvas.focus({ preventScroll: true });
    }
  }
  $("keyboard").onclick = () => togglePanel($("panel").hidden);
  $("scale").onclick = () => {
    if (zoom > 1 && desk.classList.contains("split")) {
      resetSplit();
      canvas.focus({ preventScroll: true });
      return;
    }
    autoFill = false;
    zoom = zoom > 1 ? 1 : 2;
    if (zoom > 1 && portrait.matches && desk.classList.contains("split")) {
      // Make room vertically too, without overwriting the saved divider.
      const size = Math.min(Number(splitter.getAttribute("aria-valuemax")), 100 * height * zoom / area.clientHeight);
      area.style.setProperty("--screen-share", size + "%");
      splitter.setAttribute("aria-valuenow", Math.round(size));
    }
    const fit = Math.min(stage.clientWidth / canvas.width, stage.clientHeight / canvas.height);
    left = stage.clientWidth / 2 - padPosition.x * canvas.width * fit * zoom;
    top = stage.clientHeight / 2 - padPosition.y * canvas.height * fit * zoom;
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
    if (dx || dy) {
      if (p) send({ type: "wheel", ...normalized(p), dx, dy });
      else pad("wheel", 0, dx, dy);
    }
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
  function flushPad() {
    cancelAnimationFrame(padFrame);
    padFrame = 0;
    if (pendingPad && ready) send(pendingPad);
    pendingPad = null;
  }
  function pad(action, button = 0, dx = 0, dy = 0) {
    if (!ready) return;
    if (action === "move") {
      pendingPad ||= { type:"pad", action, button, dx:0, dy:0 };
      pendingPad.dx += dx;
      pendingPad.dy += dy;
      if (!padFrame) padFrame = requestAnimationFrame(flushPad);
    } else {
      flushPad();
      send({ type:"pad", action, button, dx, dy });
    }
  }
  function padMouse(held, button = 0) {
    if (pure) pad(held ? "down" : "up", button);
    else mouse(held ? "mousedown" : "mouseup", showPointer(), button);
  }
  const names = {
    back:t("后退","Back"), forward:t("前进","Forward"),
    zoomIn:t("放大","Zoom in"), zoomOut:t("缩小","Zoom out"),
    mission:t("调度中心","Mission Control"), windows:t("应用窗口","App windows"),
    left:t("左侧桌面","Desktop left"), right:t("右侧桌面","Desktop right"),
    desktop:t("显示桌面","Show desktop"),
  };
  const gestures = trackpad({
    move(dx, dy) {
      const speedFactor = Math.min(1.8, .35 + Math.hypot(dx, dy) * .09) * speed.valueAsNumber / 100;
      const unit = speedFactor / Math.max(1, surface.clientWidth);
      if (pure) return pad("move", 0, dx * unit, dy * unit * ratio);
      padPosition.x = clamp(padPosition.x + dx * unit, 0, 1);
      padPosition.y = clamp(padPosition.y + dy * unit * ratio, 0, 1);
      if (zoom > 1) {
        const point = padPoint();
        left += clamp(point.x, 12, stage.clientWidth - 12) - point.x;
        top += clamp(point.y, 12, stage.clientHeight - 12) - point.y;
        layout();
      }
      mouse("mousemove", showPointer());
    },
    click(button) {
      if (padButton !== null) return;
      padMouse(true, button);
      padMouse(false, button);
    },
    drag(held) {
      if (padButton !== null) return;
      padMouse(held);
      if (held) feedback(t("拖拽中","Dragging"));
      else $("feedback").textContent = "";
    },
    scroll(dx, dy) {
      if (padButton !== null) return;
      wheel(pure ? null : padPoint(), -dx / 24, -dy / 24);
    },
    gesture(name) {
      if (!mac || padButton !== null) return;
      flushPad();
      send({ type:"gesture", name });
      feedback(names[name]);
    },
    haptic() { if (vibrate.checked) navigator.vibrate?.(8); },
  });
  $("pad").oncontextmenu = e => e.preventDefault();
  surface.onpointerdown = e => {
    if (!ready) return;
    e.preventDefault();
    if (!$("panel").hidden) togglePanel(false);
    if (!pure) canvas.focus({ preventScroll:true });
    surface.setPointerCapture(e.pointerId);
    gestures.down(e.pointerId, e.clientX, e.clientY);
  };
  surface.onpointermove = e => gestures.move(e.pointerId, e.clientX, e.clientY);
  surface.onpointerup = e => gestures.up(e.pointerId);
  for (const button of document.querySelectorAll("[data-button]")) {
    button.onpointerdown = e => {
      if (!ready || padButton !== null) return;
      e.preventDefault();
      gestures.cancel();
      button.setPointerCapture(e.pointerId);
      padButton = e.pointerId;
      padMouse(true, Number(button.dataset.button));
    };
    button.onpointerup = e => {
      if (padButton !== e.pointerId) return;
      padButton = null;
      padMouse(false, Number(button.dataset.button));
    };
  }

  function setPad(active) {
    release();
    pure = active;
    dragging = false;
    togglePanel(false);
    $("desk").classList.toggle("pad-only", active);
    const mode = $("pad-mode");
    mode.setAttribute("aria-pressed", String(active));
    mode.querySelector("span").textContent = active ? t("桌面","Desktop") : t("纯触控板","Pad only");
    mode.querySelector("use").setAttribute("href", active ? "#monitor" : "#track");
    $("pad-label").textContent = active ? t("纯触控板 · 已暂停传图","Trackpad · Video paused") : t("触控板","Trackpad");
    $("feedback").textContent = "";
    explain();
    layout();
    if (ready) display(!active);
  }
  $("pad-mode").onclick = () => { if (ready) setPad(!pure); };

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
      autoFill = false;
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
    gestures.cancel();
    flushPad();
    clearModifiers();
    padButton = null;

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
  let composing = false, live = false;
  const modButtons = $("modifiers").querySelectorAll("[data-mod]");
  const strip = $("shortcut-strip");
  new ResizeObserver(([entry]) => {
    const width = entry.contentRect.width;
    if (!width) return;
    const gap = parseFloat(getComputedStyle(strip).columnGap);
    const min = parseFloat(getComputedStyle(strip.firstElementChild).minWidth);
    const count = Math.max(1, Math.floor((width + gap) / (min + gap)));
    strip.style.setProperty("--key-pitch", (width + gap) / count + "px");
  }).observe(strip);
  function clearModifiers() {
    mods.clear();
    for (const b of modButtons) b.setAttribute("aria-pressed", "false");
  }
  function keyPress(key, combo = false) {
    if (!ready) return;
    const held = new Set(mods);
    if (combo) held.add(mac ? "Meta" : "Control");
    for (const key of held) send({ type:"keydown", key });
    send({ type:"keydown", key });
    send({ type:"keyup", key });
    for (const key of [...held].reverse()) send({ type:"keyup", key });
    clearModifiers();
  }
  $("modifiers").onpointerdown = $("shortcuts").onpointerdown = e => e.preventDefault();
  for (const button of modButtons) {
    button.onclick = () => {
      const key = button.dataset.mod;
      if (mods.has(key)) mods.delete(key); else mods.add(key);
      button.setAttribute("aria-pressed", String(mods.has(key)));
      text.focus();
    };
  }
  $("shortcuts").onclick = e => {
    const button = e.target.closest("button");
    if (!button) return;
    const { key, combo } = button.dataset;
    if (key || combo) keyPress(key || combo, !!combo);
  };
  function commit() {
    if (!ready || composing || !text.value) return;
    const chars = Array.from(text.value);
    text.value = "";
    if (mods.size && chars.length === 1) return keyPress(chars[0]);
    clearModifiers();
    for (let i = 0; i < chars.length; i += 1000) {
      send({ type:"text", text:chars.slice(i, i + 1000).join("") });
    }
  }
  function setLive(value) {
    live = value;
    $("live").setAttribute("aria-pressed", String(live));
    text.placeholder = live ? t("输入即发送","Type to send") : t("输入文字或粘贴后发送","Type or paste");
    $("typing").querySelector("button").textContent = live ? t("回车","Enter") : t("发送","Send");
  }
  $("live").onclick = () => {
    if (composing || text.value) {
      text.focus();
      return;
    }
    setLive(!live);
    text.focus();
  };
  text.oncompositionstart = () => { composing = true; };
  text.oncompositionend = () => {
    composing = false;
    if (live) requestAnimationFrame(commit);
  };
  text.onbeforeinput = e => {
    if (!live || composing || e.isComposing || text.value) return;
    if (e.inputType !== "deleteContentBackward" && e.inputType !== "deleteContentForward") return;
    e.preventDefault();
    keyPress(e.inputType === "deleteContentBackward" ? "Backspace" : "Delete");
  };
  text.oninput = e => {
    if (!e.isComposing && !composing && (live || (mods.size && Array.from(text.value).length === 1))) commit();
  };
  $("typing").onsubmit = e => {
    e.preventDefault();
    if (composing) return;
    if (!text.value) keyPress("Enter"); else commit();
    text.focus();
  };
  return {
    get pure() { return pure; },
    home() { setPad(false); },
    prepare(aspect) {
      ratio = Number.isFinite(aspect) && aspect > 0 ? aspect : 16 / 10;
      updateSplit();
    },
    start(isMac) {
      ready = true;
      mac = isMac;
      updateSplit();
      layout();
      if (!pure) canvas.focus({ preventScroll: true });
    },
    layout,
    updateSplit,
    pause() {
      release();
      ready = dragging = false;
      $("options").close();
      clearTimeout(feedbackTimer);
      composing = false;
      togglePanel(false);
      $("cursor").hidden = true;
    },
    reset() {
      this.pause();
      zoom = 1;
      autoFill = true;
      padPosition = { x: .5, y: .5 };
      text.value = "";
      setLive(false);
    },
  };
}
