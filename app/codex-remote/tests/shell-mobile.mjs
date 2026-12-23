// Exercise real service-worker installation and reload without a live account.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { once } from "node:events";

const { chromium } = createRequire(import.meta.url)("playwright");
const root = new URL("../dist/", import.meta.url);
let blocked = false, reads = 0;
const server = createServer((req, res) => {
  if (req.url === "/api/state?limit=20") {
    reads++;
    res.writeHead(401, { "Content-Type": "application/json" }).end("{}");
    return;
  }
  if (blocked) return res.writeHead(503).end();
  const path = req.url === "/" ? "index.html" : req.url.slice(1);
  const file = new URL(path, root);
  const type = { js: "text/javascript", css: "text/css", html: "text/html", svg: "image/svg+xml" }[path.split(".").pop()];
  if (!file.href.startsWith(root.href) || !type) return res.writeHead(404).end();
  res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" }).end(readFileSync(file));
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(8000);
  const origin = "http://127.0.0.1:" + server.address().port;
  await page.goto(origin);
  await page.locator(".pair").waitFor();
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  const paths = await page.evaluate(async () => {
    const cache = await caches.open((await caches.keys())[0]);
    return (await cache.keys()).map(req => new URL(req.url).pathname);
  });
  assert(paths.includes("/") && paths.some(p => p.endsWith(".css")));
  assert(paths.every(p => p === "/" || p.startsWith("/assets/")));
  const before = reads;
  blocked = true;
  await page.reload();
  await page.locator(".pair").waitFor();
  assert(reads > before);
  console.log("Cached shell loaded with origin assets unavailable. Authorization rechecked.");
} finally {
  await browser?.close();
  server.close();
  server.closeAllConnections();
}
