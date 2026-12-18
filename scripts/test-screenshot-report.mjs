import assert from "node:assert/strict";

// Reuse the synthetic Retina screen and mocked Tauri bridge in test-screenshot-ui.mjs.
export async function testScreenshotReport({ page, drag, key }) {
  const toolbar = page.locator(".shot-toolbar");
  const note = page.getByLabel("标注说明", { exact: true });
  await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 16;
    canvas.height = 16;
    localStorage.setItem("devlauncher_screenshots", JSON.stringify([{
      id: "legacy", createdAt: 1, title: "旧报告", width: 16, height: 16, data: canvas.toDataURL("image/jpeg").split(",")[1],
    }]));
  });
  const records = () => page.evaluate(async () => {
    const read = request => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await read(indexedDB.open("devlauncher-reports"));
    try {
      const transaction = db.transaction(["reports", "images"]);
      const [rows, images] = await Promise.all(["reports", "images"].map(key => read(transaction.objectStore(key).getAll())));
      return Promise.all(rows.map(async (row, i) => ({
        ...row, blob: images[i] instanceof Blob, image: Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await images[i].arrayBuffer()))),
      })));
    } finally { db.close(); }
  });
  const copies = () => page.evaluate(() => window.shot.calls.filter(cmd => cmd === "set_clipboard_image").length);
  const before = await copies();
  await page.evaluate(() => window.shot.ready());
  await page.locator(".shot-start").waitFor();
  await drag(120, 100, 760, 460);
  await toolbar.waitFor();
  await key("b");
  await drag(200, 190, 440, 280);
  await note.fill("初始说明");
  await note.press("Enter");
  await page.getByTitle("存入截图问题报告", { exact: true }).click();
  await toolbar.waitFor({ state: "detached" });
  const initial = await records();
  const original = initial.find(row => row.id !== "legacy");
  assert.equal(initial.length, 2);
  assert.ok(initial.every(row => row.blob && !row.data && row.thumbnail.startsWith("data:image/jpeg;")));
  assert.equal(await page.evaluate(() => localStorage.getItem("devlauncher_screenshots")), null);
  const [box] = original.annotations;
  assert.equal(box.kind, "boxCallout");
  assert.deepEqual(box.rect, { x: 0.125, y: 0.25, w: 0.375, h: 0.25 });

  // A second document exercises the report's real edit button and storage event.
  await page.evaluate(() => {
    window.shot.pendingEdits = 0;
    window.addEventListener("storage", event => {
      if (event.key === "devlauncher_pending_screenshot_edit" && event.newValue) window.shot.pendingEdits++;
    });
    const frame = document.createElement("iframe");
    frame.id = "report";
    frame.src = "/index.html?view=screenshotai";
    frame.style.cssText = "position:fixed;inset:0;width:100%;height:100%;border:0;z-index:2147483647";
    document.body.append(frame);
  });
  const report = page.frameLocator("#report");
  await report.getByPlaceholder("说明", { exact: true }).fill("报告中修改\n第二行");
  const edit = report.getByRole("button", { name: "编辑", exact: true });
  await edit.evaluate(() => { window.shot.failEditor = true; });
  await edit.click();
  await report.getByRole("alert").filter({ hasText: "请先完成当前工作流截图" }).waitFor();
  assert.equal(await page.evaluate(() => window.shot.pendingEdits), 0);
  assert.equal(await page.evaluate(() => localStorage.getItem("devlauncher_pending_screenshot_edit")), null);
  await edit.evaluate(() => { window.shot.failEditor = false; });
  await edit.click();
  await toolbar.waitFor();
  assert.equal(await page.evaluate(() => window.shot.pendingEdits), 1);
  await page.locator("#report").evaluate(frame => frame.remove());
  // The original target center remains inside the box after fitting the image to the editor.
  await page.mouse.dblclick(348, 240);
  assert.equal(await note.inputValue(), "报告中修改\n第二行");
  await note.fill("重新编辑");
  await note.press("Enter");
  await key("Enter");
  await toolbar.waitFor({ state: "detached" });
  assert.equal(await copies(), before);
  const saved = await records();
  assert.equal(saved.length, 2);
  const edited = saved.find(row => row.id === original.id);
  assert.deepEqual(edited.image, original.image);
  assert.deepEqual(edited.annotations, [{ ...box, label: "重新编辑" }]);
}
