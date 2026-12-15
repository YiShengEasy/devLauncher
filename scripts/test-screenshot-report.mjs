import assert from "node:assert/strict";

// Reuse the synthetic Retina screen and mocked Tauri bridge in test-screenshot-ui.mjs.
export async function testScreenshotReport({ page, drag, key }) {
  const toolbar = page.locator(".shot-toolbar");
  const note = page.getByLabel("标注说明", { exact: true });
  const records = () => page.evaluate(() => JSON.parse(localStorage.getItem("devlauncher_screenshots") ?? "[]")
    .map(({ id, annotations }) => ({ id, annotations })));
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
  const [original] = await records();
  await page.evaluate(() => {
    window.shot.firstReportImage = JSON.parse(localStorage.getItem("devlauncher_screenshots"))[0].data;
  });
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
  assert.equal(saved.length, 1);
  assert.equal(saved[0].id, original.id);
  assert.ok(await page.evaluate(() => JSON.parse(localStorage.getItem("devlauncher_screenshots"))[0].data === window.shot.firstReportImage));
  assert.deepEqual(saved[0].annotations, [{ ...box, label: "重新编辑" }]);
}
