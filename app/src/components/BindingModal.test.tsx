import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { BindingModal } from "./BindingModal";
import { shortcutForSave } from "./ShortcutOptions";

afterEach(() => vi.unstubAllGlobals());

const actions = { onClose: vi.fn(), onSave: vi.fn() };
const app = { type: "app", name: "Demo", target: "/Applications/Demo.app" } as const;

it("edits a legacy Codex binding as a single Remote Office catalog choice", () => {
  const html = renderToStaticMarkup(<BindingModal {...actions} keyId="Q"
    initialAction={{ type: "builtin", name: "Codex 远程访问", feature: "codexremote" }} />);
  expect(html).toContain("<strong>远程办公</strong>");
  expect(html).toContain('value="remotedesk"');
  expect(html).not.toContain('value="codexremote"');
});

it("explains script execution only for keyboard shell file bindings", () => {
  const file = { type: "file", name: "Demo", target: "/tmp/demo.SH" } as const;
  const render = (target: string, bindingLabel?: string) => renderToStaticMarkup(
    <BindingModal {...actions} keyId="Q" initialAction={{ ...file, target }} bindingLabel={bindingLabel} />,
  );
  expect(render(file.target)).toContain("在内置终端执行脚本");
  expect(render(file.target, "Step")).not.toContain("在内置终端执行脚本");
  expect(render("/tmp/demo.sh.txt")).not.toContain("在内置终端执行脚本");
});

it("defaults to keyboard-only on Mac and preserves legacy global bindings", () => {
  vi.stubGlobal("navigator", { platform: "MacIntel" });
  const fresh = renderToStaticMarkup(<BindingModal {...actions} keyId="Q" />);
  expect(fresh).toContain("快捷键范围");
  expect(fresh).not.toContain("修饰键");
  const legacy = renderToStaticMarkup(<BindingModal {...actions} keyId="7" initialAction={app} macCtrlShortcuts={false} />);
  expect(legacy).toContain("⌘ ⌥ 7");
  expect(legacy).toContain("修饰键");
  expect(legacy).not.toContain("前台应用");
});

it("shows the scoped app and uses the per-key modifier before the global preference", () => {
  vi.stubGlobal("navigator", { platform: "MacIntel" });
  const html = renderToStaticMarkup(<BindingModal {...actions} keyId="a" initialAction={app}
    initialShortcut={{ scope: "app", app: "/Applications/Editor.app", modifier: "ctrl" }} macCtrlShortcuts={false} />);
  expect(html).toContain("Ctrl + A");
  expect(html).toContain("Editor.app");
  expect(html).toContain("/Applications/Demo.app");
});

it("leaves non-key actions unchanged", () => {
  vi.stubGlobal("navigator", { platform: "MacIntel" });
  expect(renderToStaticMarkup(<BindingModal {...actions} keyId="Q" bindingLabel="Step" />)).not.toContain("快捷键范围");
  expect(renderToStaticMarkup(<BindingModal {...actions} keyId="F12" />)).not.toContain("快捷键范围");
});

it("offers Windows users the legacy Alt default and respects keyboard-only bindings", () => {
  vi.stubGlobal("navigator", { platform: "Win32" });
  const fresh = renderToStaticMarkup(<BindingModal {...actions} keyId="Q" />);
  expect(fresh).toContain("快捷键范围");
  expect(fresh).toContain("Alt + Q");
  expect(fresh).not.toContain("指定应用");
  const keyboard = renderToStaticMarkup(<BindingModal {...actions} keyId="Q"
    initialAction={app} initialShortcut={{ scope: "keyboard" }} />);
  expect(keyboard).toContain("键盘内");
  expect(keyboard).not.toContain("Alt + Q");
});

it("preserves Mac scope and modifier when editing the action on Windows", () => {
  vi.stubGlobal("navigator", { platform: "Win32" });
  const synced = { scope: "app", app: "/Applications/Editor.app", modifier: "cmdOption" } as const;
  const html = renderToStaticMarkup(<BindingModal {...actions} keyId="Q"
    initialAction={app} initialShortcut={synced} />);
  expect(html).toContain("本机仅在键盘内执行");
  expect(html).not.toContain("Alt + Q");
  expect(shortcutForSave(synced)).toEqual(synced);
  const global = { scope: "global", modifier: "ctrl" } as const;
  expect(shortcutForSave(global)).toEqual(global);
});
