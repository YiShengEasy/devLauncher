import { openPicker } from "./picker.js";
import { controls } from "./controls.js";

// Clear one-use data before doing any asynchronous work. A reload of this
// history entry must never open the default gateway with a different cookie.
const scoped = location.hash.startsWith("#route=") || history.state?.scopedDesktop === true;
const routeOrigin = window.top === window && location.origin === window.devLauncherServer?.origin &&
  location.pathname === "/desktop/" && !location.search;
let handoffFragment = scoped && routeOrigin ? location.hash : "";
if (scoped) history.replaceState({ scopedDesktop: true }, "", location.pathname);
let session, expiryTimer;
let phoneRoute = "";
let phoneHeartbeat;
function returnToGroup() {
  clearInterval(phoneHeartbeat);
  const data = JSON.stringify({ operation:"close", id:phoneRoute });
  void fetch("/api/group", { method:"POST", redirect:"error", headers:{ "Content-Type":"application/json" },
    body:data, keepalive:true }).catch(() => {});
  location.replace("/?group=1");
}

const $ = id => document.getElementById(id);
const desk = $("desk"), canvas = $("screen"), gate = $("gate"), pin = $("pin");
const context = canvas.getContext("2d", { alpha: false });
const localeKey = "devlauncher.viewer.language";
let preference = new URL(location.href).searchParams.get("lang");
try { preference ||= localStorage.getItem(localeKey); } catch { /* storage disabled */ }
const english = preference ? preference === "en" : !/^zh/i.test(navigator.language);
const t = (zh, en) => english ? en : zh;
if (english) {
  document.documentElement.lang = "en";
  for (const element of document.querySelectorAll("[data-en]")) element.textContent = element.dataset.en;
  for (const attr of ["aria-label", "placeholder"]) {
    for (const element of document.querySelectorAll("[data-en-" + attr + "]")) {
      element.setAttribute(attr, element.getAttribute("data-en-" + attr));
    }
  }
}
$("locale").textContent = t("English", "简体中文");
$("locale").onclick = () => {
  const next = t("en", "zh");
  const url = new URL(location.href);
  url.searchParams.delete("lang");
  try { localStorage.setItem(localeKey, next); } catch { url.searchParams.set("lang", next); }
  location.replace(url);
};

const host = location.host;
const paired = location.pathname === "/desktop/";
const embedded = paired && window.parent !== window && new URL(location.href).searchParams.has("embedded");
if (embedded) {
  document.documentElement.dataset.embedded = "true";
  $("devices").onclick = () => window.parent.postMessage({ type: "desktop.devices" }, location.origin);
}
function leaveViewer() {
  if (embedded) window.parent.postMessage("desktop.close", location.origin);
  else location.replace("/");
}
$("host").textContent = host;
// Keep the text field visible on mobile browsers whose on-screen keyboard overlays the page.
function fitKeyboard() {
  const viewport = window.visualViewport;
  const fitting = desk.classList.contains("typing") && viewport && Math.abs(viewport.scale - 1) < 0.01;
  desk.style.height = fitting ? viewport.height + "px" : "";
  desk.style.setProperty("--ime-top", fitting && !embedded ? viewport.offsetTop + "px" : "0px");
}
window.visualViewport?.addEventListener("resize", fitKeyboard);
window.visualViewport?.addEventListener("scroll", fitKeyboard);
document.addEventListener("focusin", fitKeyboard);
let socket, credentials, reconnect, retry = 0, suspended = false, heartbeat, attempt, routeTimer, watchdog;
const network = navigator.connection;
let offline = !navigator.onLine;
let slow = 0, fast = 0, congested = false, sentQuality;
const edgeChoice = $("video-edge"), fpsChoice = $("video-fps");
const legacy = $("quality");
const auto = t("自动", "Auto");
const options = new Map([
  [legacy, [["auto",auto],["smooth",t("流畅","Smooth")],["sharp",t("高清","Sharp")]]],
  [edgeChoice, [["0",auto],["1280","720p"],["1920","1080p"],["2560","2K"],["4096",t("原始分辨率","Native")]]],
  [fpsChoice, [["0",auto], ...[15,30,45,60].map(n=>[String(n),n+" FPS"])]],
]);
function labelOf(field) {
  return options.get(field).find(([v])=>v === field.value)[1];
}
let closeChoice;
for (const [field, entries] of options) {
  field.onclick = () => {
    closeChoice = openPicker(field, {
      title: field.querySelector("small")?.textContent || t("画面质量", "Quality"),
      value: field.value, closeLabel: t("关闭","Close"),
      options: entries.map(([value,label])=>({value,label})),
      onValueChange(value) {
        field.value = value;
        if (field === legacy) { if (socket) socket.pressure = undefined; updateQuality(); }
        else applyVideo(edgeChoice.value, fpsChoice.value);
      },
    });
  };
}
const videoKey = "devlauncher.viewer.video.v1";
let videoEnabled = false, relayLimited = false;
try {
  const saved = JSON.parse(localStorage.getItem(videoKey));
  for (const [field, value] of [[edgeChoice, saved?.edge], [fpsChoice, saved?.fps]]) {
    if (options.get(field).some(([id]) => +id === value)) field.value = String(value);
  }
} catch { /* Private browsing or an older setting. */ }

function setVideoOptions(enabled, limited) {
  if (videoEnabled !== !!enabled || !socket) closeChoice?.();
  videoEnabled = !!enabled;
  relayLimited = !!limited;
  $("quality").hidden = videoEnabled;
  $("video-settings").hidden = !videoEnabled;
  if (!videoEnabled) $("video-options").close();
  else updateQuality();
}

// Keep the requested JPEG preset. Back off only while sustained frame
// pressure blocks control messages, then retry during a low-latency interval.
function checkJpegPressure(ws, rtt, ack, frameMs) {
  if (ws.route || videoEnabled || legacy.value !== "sharp" || !ws.chunks) return;
  const p = ws.pressure ??= { high: 0, low: 0, until: 0, delay: 20000 };
  const now = performance.now();
  // A three-second ping interval is too long during a drag. Time the
  // complete chunk stream locally (including decode), ignoring idle time
  // before the announcement. Two separate slow frames must coincide with
  // input. Let only the periodic end-to-end measurements restore HD.
  if (frameMs !== undefined) {
    if (p.until) return;
    if (frameMs < 190 || (!pressed.size && Date.now() - lastInput > 900)) {
      p.slowFrame = undefined;
    } else if (now - p.slowFrame <= 2500) {
      p.slowFrame = undefined;
      p.until = now + p.delay;
      updateQuality();
    } else p.slowFrame = now;
    return;
  }
  if (p.until) {
    p.low = rtt < 135 && ack < 210 ? p.low + 1 : 0;
    if (now >= p.until && p.low >= 3) {
      p.until = p.low = p.high = 0;
      p.delay = Math.min(p.delay * 2, 120000);
    }
  } else {
    p.high = rtt >= 280 || ack >= 380 ? p.high + 1 : 0;
    if (p.high >= 2) p.until = now + p.delay;
  }
}
function updateQuality() {
  const edge = +edgeChoice.value, fps = +fpsChoice.value;
  const relay = relayLimited || socket?.route === "turn";
  // The paired WebSocket fallback carries JPEG over the public gateway.
  const limited = relay || scoped || (paired && direct?.identity && !socket?.route) || network?.saveData || ["slow-2g", "2g"].includes(network?.effectiveType);
  const selected = videoEnabled ? "auto" : $("quality").value;
  const reduced = selected === "sharp" && socket?.pressure?.until;
  const mode = reduced || (selected === "auto" && (limited || congested)) ? "smooth" : selected;
  if (videoEnabled) {
    for (const field of [edgeChoice, fpsChoice]) field.querySelector("span").textContent = labelOf(field);
    const resolution = edge === 4096 ? t("原始", "Native") : labelOf(edgeChoice);
    const summary = fps ? resolution + " · " + fps : resolution;
    const warning = relay && (edge > 1280 || fps > 20)
      ? t("中继连接最高为 720p、20 帧/秒。直连后恢复所选设置。", "TURN is limited to 720p at 20 FPS. Direct connections restore your settings.")
      : congested || limited
        ? t("带宽有限，建议选择自动或流畅优先。", "Bandwidth is limited. Try Auto or Smooth.")
        : "";
    $("video-summary").textContent = summary;
    $("video-settings").setAttribute("aria-label", t("画面质量，", "Video quality, ") + summary);
    $("video-settings").classList.toggle("constrained", !!warning);
    $("video-warning").hidden = !warning;
    $("video-warning").textContent = warning;
    for (const button of document.querySelectorAll("[data-preset]")) {
      button.setAttribute("aria-pressed", String(+button.dataset.edge === edge && +button.dataset.fps === fps));
    }
  } else {
    legacy.querySelector("span").textContent = reduced ? t("高清·暂用流畅", "HD · reduced")
      : mode === "smooth" && selected === "auto"
      ? t("自动·流畅", "Auto · Smooth") : labelOf(legacy);
    legacy.setAttribute("aria-description", legacy.querySelector("span").textContent);
  }
  if (socket?.readyState !== WebSocket.OPEN || desk.hidden) return;
  const message = JSON.stringify({type:"quality",mode, ...(videoEnabled && {edge, fps})});
  if (message !== sentQuality) {
    socket.send(message);
    sentQuality = message;
  }
}

function applyVideo(edge, fps) {
  edgeChoice.value = edge;
  fpsChoice.value = fps;
  try { localStorage.setItem(videoKey, JSON.stringify({ edge: +edge, fps: +fps })); } catch { /* Session only. */ }
  updateQuality();
}
const statsDialog = $("stream-stats");
document.querySelector(".connection").onclick = () => statsDialog.showModal();

// The parent and the viewer have different performance time origins. Include the
// iframe load and authorization in the initial metric, but never count an ICE
// echo or an acknowledged, discarded video frame as a rendered screen.
let firstDrawStart;
function beginFirstDraw(openedAt) {
  const now = performance.timeOrigin + performance.now();
  firstDrawStart = Number.isFinite(openedAt) && openedAt > 0 && openedAt <= now ? openedAt : now;
  for (const id of ["stat-first", "stat-first-route", "stat-first-draw"]) $(id).textContent = "—";
}
function recordFirstDraw(route, end, duration) {
  if (firstDrawStart == null || !tabVisible || controlsUI.pure || document.hidden) return;
  $("stat-first").textContent = Math.round(performance.timeOrigin + end - firstDrawStart) + " ms";
  $("stat-first-route").textContent = route;
  $("stat-first-draw").textContent = Math.round(duration) + " ms";
  firstDrawStart = null;
}

function showStats(route, rtt, host, queue, draw, rate) {
  const ms = n => Number.isFinite(n) ? Math.round(n) + " ms" : "—";
  $("stat-route").textContent = paired && !socket?.route && typeof RTCPeerConnection !== "function"
    ? t("中转 · 当前浏览器未提供 WebRTC", "Relay · WebRTC unavailable in this browser") : route;
  $("stat-streams").textContent = socket?.split ? t("输入与画面分流", "Separate input & video") : t("单通道", "Single channel");
  $("stat-refresh").textContent = video ? String(video.refreshes) : "—";
  $("stat-rtt").textContent = ms(rtt);
  $("stat-capture").textContent = ms(host?.captureMs);
  $("stat-ack").textContent = ms(host?.ackMs);
  $("stat-window").textContent = host?.window ? host.outstanding + " / " + host.window : "—";
  $("stat-target").textContent = host?.targetKbps ? host.targetKbps + " kb/s" : "—";
  $("stat-queue").textContent = ms(queue);
  $("stat-draw").textContent = ms(draw);
  $("stat-rate").textContent = rate || "—";
}

$("video-settings").onclick = () => $("video-options").showModal();
$("video-reset").onclick = () => applyVideo("0", "0");
edgeChoice.onchange = fpsChoice.onchange = () => applyVideo(edgeChoice.value, fpsChoice.value);
for (const button of document.querySelectorAll("[data-preset]")) {
  button.onclick = () => applyVideo(button.dataset.edge, button.dataset.fps);
}
let displayRevision = 0, video;
let tabVisible = true, syncDisplay;
function setDisplay(enabled) {
  displayRevision++;
  video?.reset();
  $("loading").hidden = !enabled;
  canvas.width = canvas.height = 1;
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({type:"display", enabled}));
}
const controlsUI = controls(message => {
  if (tabVisible && socket?.readyState === WebSocket.OPEN && !desk.hidden) socket.send(JSON.stringify(message));
}, t, setDisplay);

function floatingMenu(open) {
  $("tools-toggle").setAttribute("aria-expanded", String(open));
  $("floating-actions").hidden = !open;
}
$("tools-toggle").onclick = () => floatingMenu($("floating-actions").hidden);
for (const action of $("floating-actions").querySelectorAll("[data-control]")) {
  action.onclick = () => {
    $(action.dataset.control).click();
    if (action.dataset.control !== "drag") floatingMenu(false);
  };
}
function immersive(active) {
  if (embedded) window.parent.postMessage({ type: "desktop.immersive", active }, location.origin);
  if (active && !$("panel").hidden) $("keyboard").click();
  floatingMenu(false);
  $("float-tools").hidden = !active;
  desk.classList.toggle("immersive", active);
  controlsUI.updateSplit();
  $("restore").hidden = !active;
  $("full").setAttribute("aria-pressed", String(active));
  if (!active && document.fullscreenElement) document.exitFullscreen().catch(() => {});
  if (!desk.hidden) canvas.focus();
}
$("full").onclick = () => {
  immersive(true);
  // Some mobile browsers have no element fullscreen API. Hiding the bars works there too.
  desk.requestFullscreen?.().catch(() => {});
};
$("restore").onclick = () => immersive(false);
document.addEventListener("fullscreenchange", () => {
  if (!document.fullscreenElement) immersive(false);
});

function stopProbes() {
  clearTimeout(routeTimer);
  dropStandby();
  warming?.abort();
  warming = undefined;
  if (socket) {
    socket.challenger = undefined;
    socket.previousRoute = undefined;
    if (socket.comparison) socket.comparison.invalid = true;
  }
}

function cleanUp(handoff = false) {
  stopProbes();
  statsDialog.close();
  syncDisplay = undefined;
  video?.reset();
  video = undefined;
  clearTimeout(reconnect);
  clearInterval(heartbeat);
  clearTimeout(watchdog);
  if (handoff) controlsUI.pause();
  else controlsUI.reset();
  const old = socket;
  if (old) window.dispatchEvent(new CustomEvent("desktop-apps", { detail: {type:"support", ok:false} }));
  socket = null;
  setVideoOptions(false, false);
  attempt?.abort();
  attempt = null;
  old?.close();
  if (handoff) return;
  desk.hidden = true;
  immersive(false);
  canvas.width = 1;
  canvas.height = 1;
  $("loading").hidden = false;
  gate.hidden = false;
}

function showLogin(message = "") {
  gate.removeAttribute("aria-busy");
  cleanUp();
  controlsUI.home();
  credentials = null;
  suspended = false;
  retry = 0;
  $("locale").hidden = $("credentials").hidden = false;
  pin.value = "";
  pin.disabled = false;
  $("connect").textContent = t("连接电脑", "Connect");
  $("connect").disabled = false;
  $("cancel").hidden = true;
  $("notice").textContent = message;
  if (scoped) {
    clearTimeout(expiryTimer);
    clearInterval(phoneHeartbeat);
    session = null;
    $("credentials").hidden = $("locale").hidden = $("connect").hidden = true;
    $("notice").textContent = message || t("已断开。请从 DevLauncher 重新选择电脑。", "Disconnected. Select a computer again in DevLauncher.");
    if (phoneRoute) {
      $("connect").hidden = false;
      $("connect").textContent = t("返回设备组", "Back to device group");
      $("connect").type = "button";
      $("connect").onclick = returnToGroup;
      if (!message) returnToGroup();
    }
  } else if (paired) {
    $("credentials").hidden = $("locale").hidden = true;
    $("connect").textContent = embedded ? t("返回对话", "Back to chat") : t("返回手机主页", "Back to dashboard");
    $("connect").type = "button";
    $("connect").onclick = leaveViewer;
    if (!message) leaveViewer();
  } else if (message) pin.select();
}

function pending(label) {
  gate.setAttribute("aria-busy", "true");
  $("locale").hidden = $("credentials").hidden = true;
  pin.disabled = true;
  $("connect").disabled = true;
  $("connection-step").textContent = label;
  $("cancel").hidden = false;
  $("notice").textContent = "";
}

async function decode(blob) {
  if (window.createImageBitmap) return createImageBitmap(blob);
  const image = new Image();
  image.src = URL.createObjectURL(blob);
  try {
    await image.decode();
    return image;
  } finally {
    URL.revokeObjectURL(image.src);
  }
}

// One ordered access unit at a time. No AVC description means Annex B,
// with SPS/PPS carried in-band on every keyframe.
function videoSession(ws, options, canRefresh) {
  if ((!ws.route && !ws.chunks) || !window.VideoDecoder?.isConfigSupported || !window.EncodedVideoChunk) return;
  // Some Android decoders need the following sample to release the first.
  // Static desktops send only one IDR until a pixel changes.
  const config = { codec: "avc1.42002A", optimizeForLatency: true, hardwareAcceleration: "prefer-software" };
  let decoder, timer, route, supported = false, failed = false, timestamp = 0;
  const pending = new Map();
  let waitingKey = false, refreshTimer, lastRefresh = -Infinity, refreshes = 0;
  const reset = () => {
    clearTimeout(refreshTimer);
    waitingKey = false;
    clearTimeout(timer);
    for (const entry of pending.values()) entry.resolve(null);
    pending.clear();
    if (decoder?.state === "configured") decoder.close();
    decoder = undefined;
  };
  const update = () => {
    if (socket !== ws || ws.readyState !== WebSocket.OPEN || !supported || failed) return;
    const next = ws.chunks ? "wss" : ws.route === "direct" ? "p2p" : ws.route;
    if (route === next) return;
    route = next;
    ws.send(JSON.stringify({ type: "video", route }));
    setVideoOptions(options, route === "turn" || route === "wss");
  };
  const fallback = () => {
    if (!failed && route && socket === ws && ws.readyState === WebSocket.OPEN) {
      failed = true;
      ws.send(JSON.stringify({ type: "video", route: "off" }));
      setVideoOptions(false, false);
    }
    reset();
  };
  // A stalled decoder or a stale delta invalidates subsequent P-frames.
  // Keep acknowledging them, and resume only at a fresh IDR. Bound retries
  // so an incompatible decoder still gets the full JPEG fallback.
  function refresh() {
    if (waitingKey || failed || socket !== ws) return;
    if (!canRefresh || !route || performance.now() - lastRefresh < 2500) return fallback();
    reset();
    lastRefresh = performance.now();
    waitingKey = true;
    refreshes++;
    refreshTimer = setTimeout(fallback, 2000);
    ws.send('{"type":"keyframe"}');
  }
  VideoDecoder.isConfigSupported(config).then(result => {
    if (result.supported) return result;
    delete config.hardwareAcceleration;
    return VideoDecoder.isConfigSupported(config);
  }).then(result => {
    supported = result.supported;
    update();
  }).catch(() => {});
  function armWatchdog() {
    clearTimeout(timer);
    if (pending.size) timer = setTimeout(refresh, canRefresh ? 600 : 1500);
  }
  function read(data, key, queueMs) {
    if (!route || failed) throw Error("video disabled");
    if (!key && waitingKey) return null;
    if (!key && canRefresh && queueMs > 150 && performance.now() - lastRefresh >= 2500) {
      refresh();
      return null;
    }
    if (key) {
      clearTimeout(refreshTimer);
      waitingKey = false;
      // SPS carries the actual profile, constraints and level. A display
      // resize can change the required H.264 level without reconnecting.
      const bytes = new Uint8Array(data, 8);
      for (let i = 0; i + 6 < Math.min(bytes.length, 4096); i++) {
        if (bytes[i] || bytes[i+1] || bytes[i+2] !== 1 || (bytes[i+3] & 31) !== 7) continue;
        const hex = Array.from(bytes.subarray(i+4, i+7), n => n.toString(16).padStart(2,"0")).join("");
        const codec = "avc1." + hex.toUpperCase();
        if (config.codec !== codec) {
          reset();
          config.codec = codec;
        }
        break;
      }
    }
    if (!decoder) {
      const current = decoder = new VideoDecoder({
        output(frame) {
          const entry = pending.get(frame.timestamp);
          if (current !== decoder || !entry) return frame.close();
          pending.delete(frame.timestamp);
          // Some mobile decoders always hold one frame. Watch for lack
          // of progress, not for the queue to ever become completely empty.
          armWatchdog();
          entry.resolve(frame);
        },
        error() { if (current === decoder) refresh(); },
      });
      decoder.configure(config);
    }
    if (pending.size >= 3) { refresh(); return null; }
    return new Promise(resolve => {
      timestamp = Math.max(timestamp + 1, Math.round(performance.now() * 1000));
      pending.set(timestamp, { resolve });
      if (pending.size === 1) armWatchdog();
      try {
        decoder.decode(new EncodedVideoChunk({
          type: key ? "key" : "delta", timestamp, data: new Uint8Array(data, 8),
        }));
      } catch { refresh(); }
    });
  }
  return { reset, read, update, fallback, refresh, get refreshes() { return refreshes; } };
}

async function draw(data, source, revision, queueMs, prepared, superseded) {
  const header = new DataView(data, 0, 8);
  const w = header.getUint16(0), h = header.getUint16(2);
  const x = header.getUint16(4), y = header.getUint16(6);
  if (!w || !h || Math.max(w, h) > 4096) throw Error("frame");
  const avc = x === 0xffff;
  let image;
  try {
    if (avc) image = await (prepared ?? video.read(data, y & 1, queueMs));
    else {
      video?.reset();
      image = await decode(new Blob([new Uint8Array(data, 8)], { type: "image/jpeg" }));
    }
    if (!image || socket !== source || revision !== displayRevision || (avc && superseded())) return;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      $("details").textContent = w + " × " + h;
      controlsUI.layout();
    }
    if (avc) context.drawImage(image, 0, 0, w, h);
    else context.drawImage(image, x, y);
    return avc ? "H.264" : "JPEG";
  } catch (error) {
    if (!avc || !video) throw error;
    if (socket === source && revision === displayRevision) video.refresh();
  } finally {
    image?.close?.();
  }
}

const errors = {
  invalid_pin: t("PIN 不正确，请查看共享电脑上的 6 位数字。", "Incorrect PIN. Check the six digits on the shared computer."),
  expired: paired ? t("远控授权已过期，请在目标电脑上重新允许远控。", "Desktop access expired. Approve it again on the target computer.")
    : t("连接链接已失效，请重新扫码或输入新的 PIN。", "Link expired. Scan again or enter a new PIN."),
  rate_limit: t("尝试次数过多，请稍后再试或使用二维码连接。", "Too many attempts. Wait or use the QR code."),
  busy: paired ? t("其他设备正在控制桌面，请在对方断开后重试。", "Another device is controlling this desktop. Try again after it disconnects.")
    : t("已有 3 台设备连接，请先断开一台。", "Three devices are connected. Disconnect one first."),
  desktop: t("无法获取桌面或操作权限，请检查共享电脑上的提示。", "Check screen access and control permissions on the shared computer."),
};

// A healthy chat connection is only a hint. Rate-limit desktop handoffs
// independently so a flapping peer cannot repeatedly interrupt the fallback.
let lastDirectLoss = -Infinity, upgradeAfter = 0, warming, nextProbe = 0;
let wssRetryAfter = 0;
let wssChunks = false;
let direct, confirmedLan = false, confirmedP2p = false, confirmedTurn = false, triedLan = false;
const pressed = new Set();
let lastInput = 0;
// The host accepts a single viewer. Never cut over in the middle of a
// gesture, and wait for a quiet interval after keyboard or trackpad input.
for (const event of ["pointerdown", "pointerup", "pointercancel", "keydown", "keyup", "wheel", "input"]) {
  window.addEventListener(event, e => {
    const id = e.pointerId ?? e.code;
    if (event.endsWith("down")) pressed.add(id);
    if (event.endsWith("up") || event === "pointercancel") pressed.delete(id);
    lastInput = Date.now();
  }, true);
}
window.addEventListener("blur", () => pressed.clear());

// Only paired gateways advertising this protocol accept a probe alongside
// the active viewer. Login is deferred until the measured winner is chosen.
function probeWss(signal) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket("wss://" + host + "/desktop/ws");
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", fail);
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
    };
    const fail = () => {
      finish();
      ws.close();
      reject(Error("WSS probe unavailable"));
    };
    const timer = setTimeout(fail, 3800);
    signal.addEventListener("abort", fail, { once: true });
    ws.onclose = ws.onerror = fail;
    ws.onopen = () => ws.send("warm");
    ws.onmessage = event => {
      if (event.data !== "ready") return fail();
      finish();
      ws.onmessage = e => { if (e.data === "latency") ws.echo?.(); };
      resolve(ws);
    };
  });
}

// Identical to the warm RTC measurement (three ordered gateway echoes).
// A frame may straddle an echo on WSS. Never consume its binary fragments.
async function measureEcho(link) {
  if (link.route) return link.measure();
  const samples = [];
  for (let i = 0; i < 3; i++) {
    if (link.readyState !== WebSocket.OPEN) return Infinity;
    const start = performance.now();
    const ms = await new Promise(resolve => {
      const timeout = setTimeout(() => resolve(Infinity), 1100);
      link.echo = () => {
        clearTimeout(timeout);
        resolve(performance.now() - start);
      };
      link.send("latency");
    });
    link.echo = undefined;
    if (!Number.isFinite(ms)) return Infinity;
    samples.push(ms);
  }
  return samples.sort((a,b) => a-b)[1];
}

// Begin the live measurement when a candidate is ready to echo, not when
// its signaling starts. Share one sample among concurrent candidates and
// respect the server's minimum gap between batches of three.
function liveEcho() {
  const relay = socket;
  if (!direct.activeEcho || !relay || !syncDisplay || relay.stalled() || !tabVisible) return;
  const now = performance.now();
  const last = relay.comparison;
  if (last && (last.finished == null || now - last.finished < 2300)) return last.invalid ? undefined : last;
  const sample = relay.comparison = {};
  sample.ready = measureEcho(relay).catch(() => Infinity).then(ms => {
    sample.finished = performance.now();
    if (socket === relay && Number.isFinite(ms)) sample.ms = ms;
  });
  return sample;
}

function availablePaths(current, renew = false) {
  const paths = [];
  if (current !== "lan" && (network?.type !== "cellular" || (confirmedLan && !confirmedP2p))) paths.push("lan");
  if (direct.p2p && current !== "p2p" && current !== "direct") paths.push("p2p");
  if (direct.turn && (renew || current !== "turn")) paths.push("turn");
  if (direct.warmWss && current !== "wss" && performance.now() >= wssRetryAfter) paths.push("wss");
  return paths;
}

// Keep one measured, unactivated TURN allocation for this grant. A new
// channel has a three-echo budget unless the gateway accepts the binding.
let standby, turnRetryAfter = 0, retryBusyTurn = false;
function takeStandby() {
  const saved = standby;
  standby = undefined;
  if (!saved) return;
  clearTimeout(saved.expiry);
  saved.link.onclose = null;
  if (socket === saved.owner && saved.link.readyState === WebSocket.OPEN &&
      saved.link.expiresAt > Date.now() + 35000) return saved;
  saved.link.close();
}
function dropStandby() {
  takeStandby()?.link.close();
}

function retainTurn(candidate, relay) {
  const {link} = candidate;
  const remaining = link.expiresAt - Date.now() - 35000;
  if (candidate.path !== "turn" || !direct.standbyTurn || !relay.handoff || relay.route === "turn" ||
      !tabVisible || !(remaining > 0) || link.readyState !== WebSocket.OPEN) return false;
  if (!candidate.bound) {
    link.send(JSON.stringify({type:"standby", handoff:relay.handoff}));
    if (link.readyState !== WebSocket.OPEN) return false;
    candidate.bound = true;
  }
  dropStandby();
  standby = candidate;
  candidate.owner = relay;
  link.onclose = () => {
    if (standby !== candidate) return;
    clearTimeout(candidate.expiry);
    standby = undefined;
  };
  candidate.expiry = setTimeout(() => { if (standby === candidate) dropStandby(); }, remaining);
  return true;
}

async function measurePath(path, signal) {
  const candidate = (path === "turn" && takeStandby()) || {path};
  // A recovery may immediately follow the initial measurement. Reuse it
  // instead of exceeding the gateway's three echoes per five-second window.
  if (candidate.bound && performance.now() - candidate.at < 5500) return {...candidate, live:undefined, initial:false};
  const link = candidate.link ?? await (path === "wss" ? probeWss(signal) : probePath(path, signal, true, 1800));
  if (!link) return;
  const close = () => link.close();
  signal.addEventListener("abort", close, {once:true});
  try {
    if (!signal.aborted) {
      const initial = !syncDisplay;
      const live = liveEcho();
      const [ms] = await Promise.all([measureEcho(link), live?.ready]);
      if (!signal.aborted && Number.isFinite(ms) && link.readyState === WebSocket.OPEN) {
        return {...candidate, link, ms, live, initial, at:performance.now()};
      }
    }
  } catch { /* A failed echo invalidates the prepared channel. */ }
  finally { signal.removeEventListener("abort", close); }
  close();
}

// Active streams can briefly queue an echo behind a video fragment. A
// small lead must repeat in a fresh batch. On reversal, also compare the
// previous route's recent streaming RTT if its idle RTT is still similar.
function clearLead(current, ms) {
  return current != null && current - ms >= Math.max(12, current * 0.18);
}

// An ICE-backed LAN link may measure a millisecond slower than a nearby
// proxy. Prefer a verified local path within that margin, not just a chat hint.
function localTie(candidate, ms) {
  return candidate.link.route === "lan" && candidate.ms <= ms + 2;
}

function winsComparison(relay, candidate, current) {
  if (current != null && relay.route === "lan" && current <= candidate.ms + 2) return false;
  if (current != null && relay.route !== "lan" && localTie(candidate, current)) return true;
  if (!direct.activeEcho) return current != null && current - candidate.ms > Math.max(2, current * 0.04);
  if (current == null) return false;
  const now = performance.now();
  const previous = relay.previousRoute;
  const reversing = previous?.path === candidate.path && now - previous.at < 60000 &&
    candidate.ms >= previous.winner - Math.max(3, previous.winner * 0.07);
  const estimate = reversing ? Math.max(previous.ms, candidate.ms) : candidate.ms;
  const gain = current - estimate;
  if (gain <= 0) {
    relay.challenger = undefined;
    return false;
  }
  if (!reversing && clearLead(current, candidate.ms)) return true;
  const prior = relay.challenger;
  // A sub-jitter lead can be real. Require three independent wins for
  // that case, two for moderate gains, and start over on ties or losses.
  const count = prior?.path === candidate.path && now - prior.at < 30000
    ? prior.count + Number(prior.sample !== candidate.live) : 1;
  if (count >= (gain <= Math.max(3, current * 0.07) ? 3 : 2)) return true;
  relay.challenger = {path:candidate.path, at:now, sample:candidate.live, count};
  nextProbe = Math.min(nextProbe, now + 6000);
  return false;
}

// Start all transports together. Cold startup may use an early winner, but
// the remaining ICE handshakes continue on the same attempt. No second set
// of allocations is needed to compare late arrivals with the live stream.
function racePaths(paths, cold = false, renew = false) {
  const round = warming = new AbortController();
  let pending = paths.length, results = [], timer, quick, resolveFirst, initialEcho;
  const first = cold && new Promise(resolve => { resolveFirst = resolve; });
  const finish = () => {
    clearTimeout(timer);
    clearTimeout(quick);
    resolveFirst?.();
    for (const item of results) item.link.close();
    results = [];
    if (warming === round) warming = undefined;
  };
  round.signal.addEventListener("abort", finish, {once:true});
  function compare(deadline = false) {
    if (round.signal.aborted || warming !== round) return;
    results = results.filter(({link, path}) => {
      if (path === "turn" && link.expiresAt <= Date.now() + 35000) link.close();
      return link.readyState === WebSocket.OPEN;
    }).sort((a,b) => a.ms-b.ms);
    if (!results.length) {
      if (!pending) finish();
      return;
    }
    const local = results.findIndex(item => localTie(item, results[0].ms));
    if (local > 0) results.unshift(...results.splice(local, 1));
    const relay = socket;
    if (resolveFirst) {
      if (pending && !deadline) {
        timer ??= setTimeout(() => compare(true), 260);
        return;
      }
      clearTimeout(timer);
      timer = undefined;
      const best = results[0];
      initialEcho = {ms:best.ms};
      best.link.measured = results.map(({path, ms}) => ({path, ms:Math.round(ms)}));
      results.shift();
      resolveFirst(best.link);
      resolveFirst = undefined;
      // Older gateways cannot authorize probes created before the first login.
      if (!direct.standbyTurn) return round.abort();
      if (!pending && !results.length) return finish();
      if (results.length) timer = setTimeout(() => compare(true), 4400);
      return;
    }
    // Non-standby probes expire 8 s after opening. Leave room for their
    // echoes, activation and the first host message even on a slow link.
    const needPongs = !direct.activeEcho && relay?.rttSamples.length < (direct.standbyTurn ? 3 : 1);
    if (!deadline && (!syncDisplay || !relay || (!relay.stalled() && (pending || needPongs)))) {
      timer ??= setTimeout(() => compare(true), 4400);
      // A pending ICE timeout shouldn't delay a decisive measured upgrade.
      // Always preserve the full initial set of checks on cold startup.
      if (!cold && pending && results.some(item => clearLead(item.live?.ms, item.ms))) {
        quick ??= setTimeout(() => compare(true), 350);
      }
      return;
    }
    clearTimeout(timer);
    clearTimeout(quick);
    timer = quick = undefined;
    const candidates = results;
    results = [];
    const active = relay && syncDisplay && tabVisible && relay.readyState === WebSocket.OPEN &&
      (!direct.standbyTurn || relay.handoff);
    const idle = !pressed.size && Date.now() - lastInput >= 900;
    if (active) {
      const recovery = renew || relay.stalled();
      // Only a concurrent, valid echo can displace a healthy active route.
      // Early fallbacks are retained for recovery even without live samples.
      const best = (!recovery && direct.activeEcho && candidates.find(item => item.live?.ms != null)) || candidates[0];
      const current = direct.activeEcho ? best.live?.ms : relay.rttMs;
      const change = idle && (recovery || winsComparison(relay, best, current));
      relay.send(JSON.stringify({type:"pathStats", decision:change ? "switch" : "keep",
        candidate:best.path, candidateMs:Math.round(best.ms), rttMs:current, baselineMs:relay.rttMs,
        route:relay.route ?? "wss"}));
      if (change && socket === relay) {
        if (!recovery && direct.activeEcho) best.link.previousRoute = {
          path:relay.route ?? "wss", ms:current, winner:best.ms, at:performance.now(),
        };
        if (!relay.route && relay.stalled()) wssRetryAfter = performance.now() + 60000;
        best.link.measured = candidates.map(({path, ms}) => ({path, ms:Math.round(ms)}));
        best.link.previousHandoff = relay.handoff;
        for (const item of candidates) if (item !== best) item.link.close();
        cleanUp(true);
        retry = 0;
        connect(true, null, best.link);
        return;
      }
      if (!idle) nextProbe = performance.now() + 1500;
    }
    for (const item of candidates) {
      if (!active || socket !== relay || !retainTurn(item, relay)) item.link.close();
    }
    if (!pending) finish();
  }
  round.compare = compare;
  for (const path of paths) {
    let busy = false;
    measurePath(path, round.signal).catch(error => {
      busy = error?.turnBusy === true;
      return null;
    }).then(item => {
      if (round.signal.aborted) return item?.link.close();
      if (item) {
        // A probe started between the early decision and hello still has
        // the first winner's concurrent pre-login median for comparison.
        if (cold && item.initial && direct.activeEcho && initialEcho) item.live = initialEcho;
        results.push(item);
      }
      if (path === "turn") {
        // An old page may own the ten-second negotiation slot. Retry just
        // TURN once after that slot expires, then use normal failure backoff.
        retryBusyTurn = cold && busy;
        turnRetryAfter = item ? 0 : performance.now() + (retryBusyTurn ? 10500 : 45000);
      }
      pending--;
      compare();
    });
  }
  if (!pending) finish();
  return first;
}

function preferLan() {
  if (warming) return warming.compare();
  const relay = socket;
  if (!direct?.identity || !tabVisible || !relay || !syncDisplay || suspended || offline ||
      typeof RTCPeerConnection === "undefined") return;
  const turn = relay.route === "turn";
  const renew = turn && relay.expiresAt - Date.now() <= 35000;
  const fallback = turn || !relay.route;
  const canProbe = () => performance.now() >= upgradeAfter && (
    performance.now() >= nextProbe ||
    (!triedLan && ((confirmedLan && (fallback || (!confirmedP2p && relay.route === "p2p"))) ||
      (confirmedTurn && direct.turn && !relay.route))));
  const recheck = () => (standby && performance.now() - standby.at >= 8000) ||
    (!turn && retryBusyTurn && performance.now() >= turnRetryAfter);
  if (!renew && !canProbe() && !recheck()) return;
  clearTimeout(routeTimer);
  routeTimer = setTimeout(() => {
    if (socket !== relay || warming || !tabVisible) return;
    const busy = pressed.size || Date.now() - lastInput < 900;
    const full = !busy && (renew || canProbe());
    // Refresh the parked link during long gestures, but never hand off
    // until button/key release and the quiet interval above.
    if (!full && !recheck()) {
      if (busy) preferLan();
      return;
    }
    let paths = ["turn"];
    if (full) {
      triedLan = true;
      nextProbe = performance.now() + 20000;
      paths = !direct.warmWss && confirmedLan && !confirmedP2p && fallback && !renew
        ? ["lan"] : availablePaths(relay.route ?? "wss", renew);
      if (!renew && !relay.stalled() && performance.now() < turnRetryAfter) {
        paths = paths.filter(path => path !== "turn");
      }
    }
    racePaths(paths, false, renew);
  }, 350);
}

async function probePath(path, signal, warm, lanTimeout, publicTimeout = 4500) {
  const turn = path === "turn";
  const probe = new AbortController();
  const cancel = () => probe.abort();
  signal.addEventListener("abort", cancel, { once: true });
  const started = performance.now();
  let timer = setTimeout(cancel, turn ? 8500 : path === "p2p" ? publicTimeout : lanTimeout);
  // Only a late authenticated v4 update earns extra ICE time. Never hold
  // the first frame or an existing working connection for this extension.
  const supplement = () => {
    if (path !== "p2p" || !warm || probe.signal.aborted) return;
    const left = publicTimeout - (performance.now() - started);
    if (left < 1450) {
      clearTimeout(timer);
      timer = setTimeout(cancel, 1450);
    }
  };
  try {
    signal.throwIfAborted();
    return await Promise.race([
      import("./lan.js").then(async module => {
        probe.signal.throwIfAborted();
        const link = await module.openLan(direct.identity, probe.signal, path !== "lan", turn, warm, supplement);
        if (!probe.signal.aborted) return link;
        link.close();
        return null;
      }),
      new Promise((_, reject) => probe.signal.addEventListener("abort", reject, { once: true })),
    ]);
  } catch (error) {
    cancel();
    if (warm && turn && error?.turnBusy) throw error;
    return null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

async function openSocket(url, signal, restorePath) {
  // A cold race would bypass the one-shot direct retry and its backoff.
  // On repeated direct loss, let WSS stabilize before probing LAN again.
  if (direct?.identity && direct.warmWss && !restorePath && !(retry && performance.now() < upgradeAfter) &&
      typeof RTCPeerConnection !== "undefined") {
    triedLan = true;
    const winner = await racePaths(availablePaths(), true);
    if (signal.aborted) winner?.close();
    signal.throwIfAborted();
    if (winner) return winner;
    return new WebSocket(url);
  }
  // Older gateways cannot prepare multiple viewers before login.
  const useTurn = confirmedTurn && direct?.turn;
  // Desktop browsers often omit navigator.connection.type, and the chat
  // handshake can still be in flight when the desktop first opens.
  const probeLan = !confirmedP2p && network?.type !== "cellular";
  const probeDirect = confirmedLan || probeLan || (!embedded && direct?.lan);
  if (direct?.identity && (restorePath || (!retry && (probeDirect || useTurn))) &&
      typeof RTCPeerConnection !== "undefined") {
    if (!restorePath) triedLan = !embedded || confirmedLan || confirmedTurn;
    // Host-only ICE does not wait for STUN or allocate TURN. Recheck it even
    // with a stale relay hint after Wi-Fi returns, including lease renewal.
    const paths = [];
    if (restorePath) paths.push(restorePath);
    else if (probeLan || useTurn || (confirmedLan && !confirmedP2p) || (!embedded && direct.lan)) paths.push("lan");
    // On a cold open without a route hint only try host candidates. Do not
    // wait for STUN/TURN before showing a usable fallback.
    if (!restorePath && (confirmedLan || useTurn || !embedded)) {
      if (!useTurn && direct.p2p) paths.push("p2p");
      if (useTurn || (direct.turn && direct.p2p)) paths.push("turn");
    }
    for (const path of paths) {
      signal.throwIfAborted();
      const lanTimeout = restorePath ? 1800 : confirmedLan ? 3000 : embedded && !useTurn ? 1100 : 1800;
      const candidate = await probePath(path, signal, false, lanTimeout, restorePath ? 3000 : 5000);
      if (candidate) return candidate;
    }
  }
  signal.throwIfAborted();
  return new WebSocket(url);
}

async function connect(handoff = false, restorePath = null, prepared = null) {
  if (!credentials || suspended || !tabVisible || attempt) return prepared?.close();
  if (scoped && (!session || session.purpose !== "desktop" || session.expiresAt <= Date.now())) return showLogin(expiredRoute);
  if (offline) return pending(t("网络已断开，联网后自动重连", "Offline. Reconnecting when online."));
  const controller = attempt = new AbortController();
  if (!handoff) pending(retry ? t("正在重连…", "Reconnecting…") : t("正在连接…", "Connecting…"));
  const url = (location.protocol === "https:" ? "wss://" : "ws://") + host + (scoped ? session.base : "") + (paired ? "/desktop/ws" : "/ws");
  let ws, displayed = false;
  try {
    ws = scoped ? new WebSocket(url) : prepared ?? await openSocket(url, controller.signal, restorePath);
  } catch {
    return lost();
  }
  if (attempt !== controller) return ws.close();
  socket = ws;
  nextProbe = performance.now() + (!prepared && direct?.warmWss && !direct.standbyTurn && ws.route !== "lan" ? 2500 : 20000);
  if (ws.readyState > WebSocket.OPEN) return lost();
  slow = fast = 0;
  congested = false;
  sentQuality = undefined;
  const connected = () => !paired ? t("已连接", "Connected")
    : ws.route === "lan" ? t("局域网", "LAN")
    : ws.route === "p2p" && ws.ipv6 === true ? t("IPv6 直连", "IPv6 direct")
    : ws.route === "p2p" ? t("公网直连", "P2P")
    : ws.route === "turn" ? t("TURN 中继", "TURN relay")
    : ws.route === "direct" ? t("直连", "Direct") : t("中转", "Relay");
  ws.binaryType = "arraybuffer";
  let started = Date.now();
  let sample = performance.now(), bytes = 0, count = 0, codec;
  let frames = Promise.resolve(), hello, lastResponse = started;
  const earlyFrames = [];
  let pingId = 0, pingTime, queueMs = 0, drawMs = 0;
  ws.rttSamples = [];
  let lastPong;
  ws.stalled = () => (lastPong ? Date.now() - lastPong > 5500 : Date.now() - started >= 1300) ||
    (!ws.route && !displayed && Date.now() - started >= 1300);
  function checkProgress() {
    if (socket !== ws || !tabVisible || !direct?.identity || !hello || !ws.stalled()) return;
    if (warming) return warming.compare();
    if (Date.now() - (ws.recoveryAt ?? 0) < 4000) return;
    ws.recoveryAt = Date.now();
    nextProbe = upgradeAfter = 0;
    preferLan();
  }
  showStats(connected());
  function ping() {
    checkProgress();
    if (Date.now() - lastResponse > 10000 || (!displayed && Date.now() - started > 12000)) {
      lost();
    } else if (ws.readyState === WebSocket.OPEN && hello) {
      pingTime = performance.now();
      ws.send(JSON.stringify({ type: "ping", id: ++pingId, stats: true,
        rttMs: ws.rttMs, route: ws.route ?? "wss", refreshes: video?.refreshes,
        queueMs: count ? Math.round(queueMs/count) : undefined,
        drawMs: count ? Math.round(drawMs/count) : undefined }));
    }
  }
  heartbeat = setInterval(ping, 3000);
  ws.onopen = () => {
    if (ws !== socket) return;
    ws.chunks = wssChunks && !ws.route;
    ws.send(JSON.stringify({ ...credentials, measured: ws.measured,
      ...(direct?.standbyTurn && { standbyTurn:true, handoff:ws.previousHandoff }),
      ...(paired && wssChunks && { chunks: ws.chunks, viewer: true, rtc: typeof RTCPeerConnection === "function",
        secure: window.isSecureContext, direct: !!direct, turn: !!direct?.turn, p2p: !!direct?.p2p }) }));
  };
  let partial, offset = 0, announced, sequence = 0, decoded = 0;
  const progress = (binary, assembled, decode = false) => {
    if (!displayed && ws.chunks && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "frameProgress", binary, assembled, decode, visible: tabVisible, buffer: offset }));
    }
  };
  ws.onmessage = e => {
    if (socket !== ws) return;
    lastResponse = Date.now();
    if (direct?.activeEcho && e.data === "latency") return ws.echo?.();
    if (ws.chunks && typeof e.data === "string" && e.data.startsWith("frame:")) {
      const size = Number(e.data.slice(6));
      if (partial || !Number.isInteger(size) || size < 8 || size > 16 * 1024 * 1024) return ws.close();
      announced = performance.now();
      partial = new Uint8Array(size);
      offset = 0;
      progress(false, false);
      return;
    }
    if (partial && typeof e.data !== "string") {
      if (!(e.data instanceof ArrayBuffer) || !e.data.byteLength || offset + e.data.byteLength > partial.length) return ws.close();
      partial.set(new Uint8Array(e.data), offset);
      if (!offset) progress(true, false);
      offset += e.data.byteLength;
      if (offset < partial.length) return;
      e = { data: partial.buffer, announced };
      partial = undefined;
      progress(true, true);
    }
    if (typeof e.data === "string") {
      const msg = JSON.parse(e.data);
      if (msg.error) return showLogin(errors[msg.error] || t("连接失败，请重新扫码。", "Connection failed. Scan again."));
      if (msg.type === "hello") {
        hello = msg;
        if (direct?.standbyTurn && typeof msg.handoff === "string") ws.handoff = msg.handoff;
        started = Date.now();
        watchdog = setTimeout(checkProgress, 1350);
        if (msg.video === true) video = videoSession(ws, msg.videoOptions === true, msg.keyframe === true);
        pin.value = "";
        gate.hidden = true;
        desk.hidden = false;
        window.dispatchEvent(new CustomEvent("desktop-apps", { detail: {type:"support", ok:hello.apps === true} }));
        // Reserve the monitor's final space before the first frame enables input.
        controlsUI.prepare(hello.screen_w / hello.screen_h);
        $("status").textContent = connected();
        $("details").textContent = msg.screen_w + " × " + msg.screen_h;
        // A hidden embedded tab keeps the transport and heartbeat. Restart the
        // first-frame deadline only when the host resumes sending frames.
        syncDisplay = () => {
          started = Date.now();
          displayed = !tabVisible || controlsUI.pure;
          setDisplay(!displayed);
          if (tabVisible && controlsUI.pure) {
            retry = 0;
            controlsUI.start(hello.mac);
          }
        };
        if (!tabVisible || controlsUI.pure) syncDisplay();
        updateQuality();
        preferLan();
        ping();
        for (const frame of earlyFrames.splice(0)) ws.onmessage(frame);
      } else if (hello?.apps === true && (msg.type === "apps" || msg.type === "openApp")) {
        window.dispatchEvent(new CustomEvent("desktop-apps", { detail:msg }));
      } else if (msg.type === "videoUnavailable") {
        video?.fallback();
      } else if (msg.type === "pong" && msg.id === pingId) {
        lastPong = Date.now();
        const ms = Math.round(performance.now() - pingTime);
        ws.rttSamples.push(ms);
        // Collect a comparable live median promptly while the other paths
        // negotiate. Keep at most one outstanding ping at a time.
        if (direct?.standbyTurn && ws.rttSamples.length < 3) {
          const previous = pingId;
          setTimeout(() => { if (socket === ws && pingId === previous) ping(); }, 150);
        }
        if (ws.rttSamples.length > 3) ws.rttSamples.shift();
        ws.rttMs = ws.rttSamples.slice().sort((a,b) => a-b)[Math.floor(ws.rttSamples.length/2)];
        $("status").textContent = connected() + " · " + ms + " ms";
        video?.update();
        const now = performance.now(), elapsed = now - sample;
        let rate;
        if (codec && elapsed >= 1000 && !controlsUI.pure && tabVisible) {
          const fps = Math.round(count * 1000 / elapsed);
          const speed = Math.round(bytes * 8 / elapsed);
          const stats = document.createElement("small");
          stats.style.display = "block";
          stats.style.fontSize = "10px";
          stats.textContent = codec + " · " + fps + t(" 帧/秒", " fps") + " · " +
            (speed >= 1000 ? (speed / 1000).toFixed(1) + " Mb/s" : speed + " kb/s");
          rate = stats.textContent;
          $("status").append(stats);
        }
        sample = now;
        showStats(connected(), ms, msg.stats, count ? queueMs / count : null, count ? drawMs / count : null, rate);
        bytes = count = queueMs = drawMs = 0;
        checkJpegPressure(ws, ms, msg.stats?.ackMs);
        slow = ms > 250 ? slow + 1 : 0;
        fast = ms < 130 ? fast + 1 : 0;
        if (slow >= 2) congested = true;
        if (fast >= 3) congested = false;
        preferLan();
        updateQuality();
      }
      return;
    }
    // SCTP streams are ordered independently. The first JPEG can beat hello.
    if (!hello && ws.split) {
      if (earlyFrames.length >= 3) return ws.close();
      earlyFrames.push(e);
      return;
    }
    // Never let a fast partial decode overtake a full frame or paint into another session.
    if (!tabVisible || controlsUI.pure) return;
    const revision = displayRevision, received = performance.now();
    // Decode adjacent AVC packets concurrently on a buffered mobile decoder.
    // Keep painting and ACKs ordered. JPEG deltas must never overtake a full frame.
    let prepared;
    const number = ++sequence;
    if ((ws.chunks || ws.split) && video && e.data.byteLength >= 8) {
      const header = new DataView(e.data, 0, 8);
      if (header.getUint16(4) === 0xffff && header.getUint16(0) && header.getUint16(2) &&
          Math.max(header.getUint16(0), header.getUint16(2)) <= 4096) {
        try {
          // Keep WebRTC and WSS decoders fed in order. Never discard an
          // encoded delta. A newer decoded picture can replace an older
          // paint without breaking the decoder chain or the ACK order.
          prepared = Promise.resolve(video.read(e.data, header.getUint16(6) & 1, 0)).then(image => {
            if (image) decoded = Math.max(decoded, number);
            return image;
          });
        }
        catch { video.refresh(); prepared = Promise.resolve(null); }
      }
    }
    frames = frames.then(async () => {
      if (socket !== ws || !hello || revision !== displayRevision) {
        (await prepared)?.close?.();
        return;
      }
      const begin = performance.now();
      const painted = await draw(e.data, ws, revision, begin - received, prepared,
        () => displayed && decoded > number);
      const end = performance.now();
      if (revision !== displayRevision) return;
      if (socket !== ws || ws.readyState !== WebSocket.OPEN) return;
      // Drain old video packets while the host switches to a full JPEG.
      ws.send('{"type":"ack"}');
      if (!painted) return;
      if (displayed && painted === "JPEG" && e.announced !== undefined) {
        checkJpegPressure(ws, undefined, undefined, end - e.announced);
      }
      queueMs += begin - received;
      drawMs += end - begin;
      codec = painted;
      count++;
      bytes += e.data.byteLength;
      $("loading").hidden = true;
      if (!displayed) {
        recordFirstDraw(connected(), end, end - received);
        displayed = true;
        retry = 0;
        controlsUI.start(hello.mac);
      }
    }).catch(() => {
      if (socket === ws && revision === displayRevision) showLogin(t("画面解码失败，请更新浏览器或重新连接。", "Cannot decode screen. Update your browser or reconnect."));
    });
  };
  function lost() {
    if (attempt !== controller) return;
    // A hidden tab may keep a healthy channel, never reacquire control behind
    // the user's back after losing it. A later visit rechecks authorization.
    if (embedded && !tabVisible) return showLogin();
    const now = performance.now();
    if (ws && !ws.route && !displayed) wssRetryAfter = now + 60000;
    // Retry the desktop's own path even if chat has moved to TURN.
    const lostPath = ws?.route === "lan" ? "lan"
      : direct?.p2p && ["p2p", "direct"].includes(ws?.route) ? "p2p" : null;
    const retryPath = !retry && now - lastDirectLoss >= 30000 ? lostPath : null;
    if (lostPath) lastDirectLoss = now;
    if (ws?.route) {
      // Retry the last direct path once without opening WSS in between.
      // After a second failure, keep the fallback stable through chat probes.
      upgradeAfter = now + (retryPath ? 12000 : 30000);
      triedLan = false;
    }
    cleanUp();
    // Five paired retries span 15.5 seconds, allowing the previous transport
    // to time out after an abrupt Wi-Fi to cellular handoff.
    if (retry >= (paired ? 5 : 4)) return showLogin(paired
      ? t("桌面连接已断开，请检查目标电脑的授权和网络。","Disconnected. Check access and the target computer’s network.")
      : t("连接中断，请确认两台设备的网络和共享状态后重新扫码。", "Disconnected. Check the network and sharing settings, then scan again."));
    pending(t("连接中断，正在重连…", "Disconnected. Reconnecting…"));
    const delay = 500 * (2 ** retry++);
    reconnect = setTimeout(() => connect(false, retryPath), delay);
  }
  ws.onclose = lost;
  ws.onerror = lost;
  if (ws.readyState === WebSocket.OPEN) ws.onopen();
}

$("leave").onclick = $("cancel").onclick = () => showLogin();
$("login").onsubmit = e => {
  e.preventDefault();
  if (scoped) {
    if (session?.purpose === "pair" && !pin.disabled && /^[A-Z0-9]{12}$/.test(pin.value)) void submitPair(session, pin.value);
    return;
  }
  if (!credentials && /^\d{6}$/.test(pin.value)) {
    beginFirstDraw();
    credentials = { pin: pin.value };
    connect();
  }
};
pin.oninput = () => { pin.value = scoped ? pin.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12) : pin.value.replace(/\D/g, ""); };

function visibility(hidden) {
  if (hidden && !suspended) {
    suspended = true;
    if (!credentials) return;
    cleanUp();
    pending(t("已暂停", "Paused"));
  } else if (!hidden && suspended) {
    suspended = false;
    connect();
  }
}
document.addEventListener("visibilitychange", () => visibility(document.hidden));
window.addEventListener("pagehide", () => visibility(true));
window.addEventListener("pageshow", () => visibility(document.hidden));
window.addEventListener("offline", () => {
  offline = true;
  if (!credentials || suspended) return;
  if (embedded && !tabVisible) return showLogin();
  cleanUp();
  pending(t("网络已断开，联网后自动重连", "Offline. Reconnecting when online."));
});
window.addEventListener("online", () => {
  if (!offline) return;
  offline = false;
  if (!credentials || suspended) return;
  retry = 0;
  cleanUp();
  connect();
});
let networkType = network?.type;
network?.addEventListener("change", () => {
  updateQuality();
  const previous = networkType;
  networkType = network.type;
  // effectiveType changes with bandwidth estimates, not just Wi-Fi handoffs.
  if (!previous || previous === networkType || offline || suspended || !credentials) return;
  if (direct?.identity) {
    retryBusyTurn = false;
    wssRetryAfter = turnRetryAfter = nextProbe = upgradeAfter = 0;
    if (!socket) {
      // Invalidate the opening attempt before a burst of cellular/Wi-Fi
      // notifications starts another allocation on the old interface.
      cleanUp();
      reconnect = setTimeout(() => connect(), 200);
    } else {
      stopProbes();
      preferLan();
    }
    return;
  }
  if (!socket) return;
  clearTimeout(routeTimer);
  routeTimer = setTimeout(() => {
    cleanUp();
    connect();
  }, 350);
});

const expiredRoute = t("连接已失效，请回到 DevLauncher 重新选择目标电脑。", "This session has expired. Select the computer again in DevLauncher.");
const needPair = t("请在「远程办公 → 我的设备」中点击目标电脑旁的「配对电脑」。", "Select Pair computer next to the target in Remote Office → My devices.");
const routeOptions = { credentials: "same-origin", cache: "no-store", redirect: "error", mode: "same-origin" };

function routeRequest(path, data, identity) {
  const headers = { "X-Codex-Remote": "1" };
  if (identity) headers["X-Codex-Identity"] = identity;
  if (data) headers["Content-Type"] = "application/json";
  return fetch(path, { ...routeOptions, signal: AbortSignal.timeout(10000), headers,
    method: data ? "POST" : "GET", body: data ? JSON.stringify(data) : undefined });
}

function pairForm(message = "") {
  gate.removeAttribute("aria-busy");
  $("credentials").hidden = false;
  $("login").querySelector("h1").textContent = t("配对目标电脑", "Pair this computer");
  $("credentials").querySelector("label").textContent = t(
    "输入目标电脑或已授权审批手机上显示的 12 位配对码。",
    "Enter the 12-character pairing code shown on the target computer or its authorized approval phone.");
  pin.inputMode = "text";
  pin.maxLength = 24;
  pin.pattern = "[A-Z0-9]{12}";
  pin.disabled = false;
  pin.value = "";
  $("connect").textContent = t("配对", "Pair");
  $("connect").disabled = false;
  $("notice").textContent = message;
  pin.focus();
}

async function submitPair(route, code) {
  if (route.expiresAt <= Date.now()) return showLogin(expiredRoute);
  pin.value = "";
  pending(t("正在配对…", "Pairing…"));
  $("cancel").hidden = true;
  try {
    const res = await routeRequest(route.base + "/api/pair", { code });
    if (route !== session) return;
    if (res.status === 401) return pairForm(t("配对码不正确或已过期。", "The code is incorrect or has expired."));
    if (res.status === 403) return pairForm(t("请核对电脑配对码。如果连接已失效，请重新选择电脑。", "Check the computer pairing code. If the request expired, select the computer again."));
    if (res.status === 429) return showLogin(t("尝试过于频繁，请稍后从 DevLauncher 重新配对。", "Too many attempts. Pair again later from DevLauncher."));
    const result = res.ok && await res.json();
    if (result.ok !== true) throw Error();
    if (route === session && result.phoneApproved === true) return showLogin(t("配对成功。远控授权正在生效，请稍后回到设备列表点击远程控制。", "Paired. Wait a moment for authorization, then select Remote control in the device list."));
    if (route === session) showLogin(t("配对成功。请在目标电脑的「我的设备」中允许远控，再回到远程办公点击目标电脑。", "Paired. Allow control under My devices on the target computer, then select it in Remote Office."));
  } catch {
    if (route === session) showLogin(t("未确认配对结果，请回到 DevLauncher 核对设备。", "Pairing could not be confirmed. Check the device in DevLauncher."));
  }
}

async function openRoute() {
  const parts = /^#route=([\w-]{22})\.([\w-]{43})\.([\w-]{22})\.(pair|desktop)$/.exec(handoffFragment);
  handoffFragment = "";
  if (!parts || !routeOrigin) return showLogin(expiredRoute);
  const [, id, code, target, purpose] = parts;
  try {
    if (sessionStorage.getItem("dl.phone.route") === id) {
      phoneRoute = id;
      phoneHeartbeat = setInterval(() => {
        if (!document.hidden) void fetch("/api/group", { method:"POST", redirect:"error",
          headers:{ "Content-Type":"application/json" }, body:JSON.stringify({operation:"heartbeat"}) }).catch(() => {});
      }, 30000);
    }
  } catch { /* Optional return destination. */ }
  pending(t("正在确认目标电脑…", "Verifying target computer…"));
  $("cancel").hidden = true;
  try {
    const response = await routeRequest("/v2/handoff", { id, code });
    if (!response.ok) return showLogin(expiredRoute);
    const route = await response.json();
    const now = Date.now();
    if (route.base !== "/s/" + id || route.target !== target || route.purpose !== purpose ||
        !Number.isSafeInteger(route.expiresAt) || route.expiresAt <= now || route.expiresAt > now + 15 * 60_000) return showLogin(expiredRoute);
    session = route;
    expiryTimer = setTimeout(() => showLogin(expiredRoute), route.expiresAt - now);
    $("host").textContent = target;
    if (purpose === "pair") return pairForm();
    beginFirstDraw();
    const path = route.base + "/api/desktop";
    const result = await routeRequest(path);
    if (session !== route) return;
    if (result.status === 401) return showLogin(needPair);
    if (!result.ok) return showLogin(expiredRoute);
    const state = await result.json();
    if (session !== route) return;
    if (state.desktop !== true) return showLogin(t("请在目标电脑上允许本机远控，再回到远程办公点击目标电脑。", "Allow this computer to control the target, then reconnect in Remote Office."));
    if (typeof state.identity !== "string" || !/^[\w-]{1,64}$/.test(state.identity)) return showLogin(expiredRoute);
    const grant = await routeRequest(path, { chunks: true, direct: false }, state.identity);
    if (session !== route) return;
    if (grant.status === 409) return showLogin(errors.busy);
    if (grant.status === 401) return showLogin(needPair);
    if (!grant.ok) return showLogin(expiredRoute);
    const invite = await grant.json();
    if (session !== route) return;
    if (typeof invite.token !== "string" || !/^[\w-]{32}$/.test(invite.token)) return showLogin(expiredRoute);
    credentials = { token: invite.token };
    wssChunks = invite.chunks === true;
    suspended = document.hidden;
    if (!suspended) connect();
  } catch {
    showLogin(t("无法验证连接，请检查网络并从 DevLauncher 重新打开。", "Unable to verify this connection. Check the network and reopen it from DevLauncher."));
  }
}

// The fragment never goes into the HTTP request. Keep it in this page's memory only.
// A bookmarked /desktop/ contains no invitation. Revalidate the paired
// browser and the current Mac grant on every direct visit.
async function currentInvitation(launch) {
  const options = { credentials: "same-origin", cache: "no-store", redirect: "error" };
  const headers = { "Content-Type": "application/json" };
  const nativeToken = sessionStorage.getItem("token");
  if (launch) {
    headers["X-Codex-Remote"] = "1";
    headers["X-Codex-Identity"] = launch.identity;
  } else if (nativeToken) {
    headers.Authorization = "Bearer " + nativeToken;
  } else {
    const response = await fetch("/api/state", options);
    if (response.status === 401) return null;
    if (!response.ok) throw Error();
    const state = await response.json();
    if (!state.desktop || !state.identity || state.readOnly || state.guest) return "";
    headers["X-Codex-Remote"] = "1";
    headers["X-Codex-Identity"] = state.identity;
    launch = {identity: state.identity, lan: true};
  }
  const response = await fetch(!launch && nativeToken ? "/desktop" : "/api/desktop", {
    ...options, method: "POST", headers, body: launch ? JSON.stringify({ direct:true, chunks:true,
      rtc: typeof RTCPeerConnection === "function", secure: window.isSecureContext }) : "{}",
  });
  if (response.status === 401) return null;
  if (response.status === 403) return "";
  if (response.status === 409) return "busy";
  if (!response.ok) throw Error();
  const invitation = await response.json();
  wssChunks = invitation.chunks === true;
  // The parent may finish a newly approved handshake while the invitation
  // is in flight. Keep the latest hint. The Mac validates every ICE offer.
  if (launch && invitation.direct) direct = { identity: launch.identity, lan: launch.lan, warmWss: invitation.warmWss === true,
    activeEcho: invitation.activeEcho === true, standbyTurn: invitation.standbyTurn === true,
    p2p: confirmedP2p || invitation.p2pAvailable === true, turn: confirmedTurn || invitation.turnAvailable === true };
  return invitation.token;
}

async function openInvitation(launch) {
  beginFirstDraw(launch?.openedAt ?? performance.timeOrigin);
  let token = location.hash.slice(1);
  if (paired) {
    if (!embedded) {
    token = sessionStorage.getItem("devlauncher.desktop.once") || "";
    sessionStorage.removeItem("devlauncher.desktop.once");
    const hint = sessionStorage.getItem("devlauncher.desktop.direct");
    sessionStorage.removeItem("devlauncher.desktop.direct");
    try { direct = hint && JSON.parse(hint); } catch { direct = undefined; }
    }
    if (!token) {
      pending(embedded ? t("正在连接…", "Connecting…") : t("正在检查远控授权…", "Checking desktop access…"));
      $("cancel").hidden = true;
      try { token = await currentInvitation(launch); }
      catch { return showLogin(t("无法检查授权，请确认网络后刷新。", "Check your connection and refresh.")); }
      if (token === null) return showLogin(t("请用已配对的浏览器打开，或返回主页配对。", "Open in your paired browser or pair on the dashboard."));
      if (token === "busy") return showLogin(errors.busy);
      if (!token) return showLogin(t("请在目标电脑上允许此设备远控，然后刷新。", "Allow this device on the target computer, then refresh."));
    }
  }
  if (location.hash) history.replaceState(null, "", location.pathname);
  if (/^[\w-]{32}$/.test(token)) {
    cleanUp();
    retry = 0;
    credentials = { token };
    connect();
  } else {
    showLogin(token ? errors.expired : "");
  }
}
// A same-document navigation would otherwise leave the first computer on
// screen after the user opened a second link in this tab. Give the second
// handoff a new document so no pending request or event can reach its socket.
if (routeOrigin) window.addEventListener("hashchange", () => {
  if (!location.hash.startsWith("#route=")) return;
  credentials = null;
  cleanUp();
  location.reload();
});
if (scoped) {
  openRoute();
} else if (embedded) {
  pending(t("正在连接…", "Connecting…"));
  let opened = false;
  window.addEventListener("message", event => {
    if (event.origin !== location.origin || event.source !== window.parent) return;
    const data = event.data;
    if (data?.type === "desktop.open" && !opened) {
      if (data.native !== true && typeof data.identity !== "string") return;
      opened = true;
      confirmedLan = data.lan === true;
      confirmedP2p = data.p2p === true;
      confirmedTurn = data.turn === true;
      openInvitation(data.native === true ? undefined : data);
    }
    if (data?.type !== "desktop.visible") return;
    // Standalone and older phone shells have no device list dialog.
    $("devices").hidden = data.devicesMenu !== true;
    if (["light", "dark", "silver"].includes(data.theme)) document.documentElement.dataset.theme = data.theme;
    // The paired dashboard may have completed a public handshake after
    // this viewer was opened. Its hint is scoped to the current iframe.
    if (typeof data.p2p === "boolean" && confirmedP2p !== data.p2p) {
      confirmedP2p = data.p2p;
      if (direct && confirmedP2p) direct.p2p = true;
      triedLan = false;
    }
    if (typeof data.turn === "boolean" && confirmedTurn !== data.turn) {
      confirmedTurn = data.turn;
      if (direct && confirmedTurn) direct.turn = true;
      triedLan = false;
    }
    if (typeof data.lan === "boolean" && confirmedLan !== data.lan) {
      confirmedLan = data.lan;
      if (confirmedLan && !opened) import("./lan.js").catch(() => {});
      triedLan = false;
    }
    if (typeof data.visible !== "boolean" || tabVisible === data.visible) return preferLan();
    // Send release before blocking input so no held keys survive the switch.
    if (!data.visible) controlsUI.pause();
    tabVisible = data.visible;
    if (tabVisible && firstDrawStart != null) beginFirstDraw();
    if (!tabVisible) {
      // Keep an authenticated controller for a hidden embedded tab, but
      // release all probes, including an unfinished initial race.
      if (!socket && retry) return showLogin();
      if (!socket) cleanUp();
      else stopProbes();
    } else if (!socket && credentials) {
      clearTimeout(reconnect);
      return connect();
    }
    syncDisplay?.();
    preferLan();
  });
} else {
  if (!paired) window.addEventListener("hashchange", () => openInvitation());
  openInvitation();
}
