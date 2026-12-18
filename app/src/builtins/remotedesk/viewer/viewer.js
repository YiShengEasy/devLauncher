import { controls } from "./controls.js";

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
$("host").textContent = host;
// Keep the text field visible on mobile browsers whose on-screen keyboard overlays the page.
function fitKeyboard() {
  desk.style.height = desk.classList.contains("typing") && window.visualViewport
    ? window.visualViewport.height + "px" : "";
}
window.visualViewport?.addEventListener("resize", fitKeyboard);
document.addEventListener("focusin", fitKeyboard);
let socket, credentials, reconnect, retry = 0, suspended = false, heartbeat;
const controlsUI = controls(message => {
  if (socket?.readyState === WebSocket.OPEN && !desk.hidden) socket.send(JSON.stringify(message));
}, t);

function immersive(active) {
  desk.classList.toggle("immersive", active);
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

function cleanUp() {
  clearTimeout(reconnect);
  clearInterval(heartbeat);
  controlsUI.reset();
  const old = socket;
  socket = null;
  old?.close();
  desk.hidden = true;
  immersive(false);
  canvas.width = 1;
  canvas.height = 1;
  $("loading").hidden = false;
  gate.hidden = false;
}

function showLogin(message = "") {
  cleanUp();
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
  if (message) pin.select();
}

function pending(label) {
  $("locale").hidden = $("credentials").hidden = true;
  pin.disabled = true;
  $("connect").disabled = true;
  $("connect").textContent = label;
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

async function draw(data, source) {
  const header = new DataView(data, 0, 8);
  const w = header.getUint16(0), h = header.getUint16(2);
  const x = header.getUint16(4), y = header.getUint16(6);
  if (!w || !h || Math.max(w, h) > 4096) throw Error("frame");
  const jpeg = await decode(new Blob([new Uint8Array(data, 8)], { type: "image/jpeg" }));
  try {
    if (socket !== source) return;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      controlsUI.layout();
    }
    context.drawImage(jpeg, x, y);
  } finally {
    jpeg.close?.();
  }
}

const errors = {
  invalid_pin: t("PIN 不正确，请查看共享电脑上的 6 位数字。", "Incorrect PIN. Check the six digits on the shared computer."),
  expired: t("连接链接已失效，请重新扫码或输入新的 PIN。", "Link expired. Scan again or enter a new PIN."),
  rate_limit: t("尝试次数过多，请稍后再试或使用二维码连接。", "Too many attempts. Wait or use the QR code."),
  busy: t("已有 3 台设备连接，请先断开一台。", "Three devices are connected. Disconnect one first."),
  desktop: t("无法获取桌面或操作权限，请检查共享电脑上的提示。", "Check screen access and control permissions on the shared computer."),
};

function connect() {
  if (!credentials || suspended) return;
  pending(retry ? t("正在重连…", "Reconnecting…") : t("正在连接…", "Connecting…"));
  const url = (location.protocol === "https:" ? "wss://" : "ws://") + host + "/ws";
  const ws = socket = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  const started = Date.now();
  let frames = Promise.resolve(), hello, displayed = false, lastResponse = started;
  let pingId = 0, pingTime;
  function ping() {
    if (Date.now() - lastResponse > 10000 || (!displayed && Date.now() - started > 12000)) {
      lost();
    } else if (ws.readyState === WebSocket.OPEN && hello) {
      pingTime = performance.now();
      ws.send(JSON.stringify({ type: "ping", id: ++pingId }));
    }
  }
  heartbeat = setInterval(ping, 3000);
  ws.onopen = () => {
    if (ws === socket) ws.send(JSON.stringify(credentials));
  };
  ws.onmessage = e => {
    if (socket !== ws) return;
    lastResponse = Date.now();
    if (typeof e.data === "string") {
      const msg = JSON.parse(e.data);
      if (msg.error) return showLogin(errors[msg.error] || t("连接失败，请重新扫码。", "Connection failed. Scan again."));
      if (msg.type === "hello") {
        hello = msg;
        pin.value = "";
        gate.hidden = true;
        desk.hidden = false;
        $("status").textContent = t("已连接", "Connected");
        $("details").textContent = msg.screen_w + " × " + msg.screen_h;
        ws.send(JSON.stringify({ type: "quality", mode: $("quality").value }));
        ping();
      } else if (msg.type === "pong" && msg.id === pingId) {
        $("status").textContent = t("已连接 · ", "Connected · ") + Math.round(performance.now() - pingTime) + " ms";
      }
      return;
    }
    // Never let a fast partial decode overtake a full frame or paint into another session.
    frames = frames.then(async () => {
      if (socket !== ws || !hello) return;
      await draw(e.data, ws);
      if (socket !== ws || ws.readyState !== WebSocket.OPEN) return;
      if (!displayed) {
        displayed = true;
        retry = 0;
        $("loading").hidden = true;
        controlsUI.start(hello.mac);
      }
      ws.send('{"type":"ack"}');
    }).catch(() => {
      if (socket === ws) showLogin(t("画面解码失败，请更新浏览器或重新连接。", "Cannot decode screen. Update your browser or reconnect."));
    });
  };
  function lost() {
    if (socket !== ws) return;
    cleanUp();
    if (retry >= 4) return showLogin(t("连接中断，请确认两台设备的网络和共享状态后重新扫码。", "Disconnected. Check the network and sharing settings, then scan again."));
    pending(t("连接中断，正在重连…", "Disconnected. Reconnecting…"));
    reconnect = setTimeout(connect, 500 * (2 ** retry++));
  }
  ws.onclose = lost;
  ws.onerror = lost;
}

$("quality").onchange = () => {
  if (socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: "quality", mode: $("quality").value }));
    canvas.focus();
  }
};
$("leave").onclick = $("cancel").onclick = () => showLogin();
$("login").onsubmit = e => {
  e.preventDefault();
  if (!credentials && /^\d{6}$/.test(pin.value)) {
    credentials = { pin: pin.value };
    connect();
  }
};
pin.oninput = () => { pin.value = pin.value.replace(/\D/g, ""); };

function visibility(hidden) {
  if (hidden && credentials && !suspended) {
    suspended = true;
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

// The fragment never goes into the HTTP request. Keep it in this page's memory only.
function openInvitation() {
  const token = location.hash.slice(1);
  if (location.hash) history.replaceState(null, "", "/");
  if (/^[\w-]{32}$/.test(token)) {
    cleanUp();
    retry = 0;
    credentials = { token };
    connect();
  } else {
    showLogin(token ? errors.expired : "");
  }
}
window.addEventListener("hashchange", openInvitation);
openInvitation();
