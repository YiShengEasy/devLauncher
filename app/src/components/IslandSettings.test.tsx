import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import IslandSettings from "./IslandSettings";

describe("island status settings", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  function render(platform: string) {
    vi.stubGlobal("navigator", { platform });
    return renderToStaticMarkup(<IslandSettings workflows={[]} onEditHandled={vi.fn()} />);
  }

  it("keeps project status and motion controls on Windows", () => {
    const html = render("Win32");
    expect(html).toContain("项目状态");
    expect(html).toContain("悬停延迟");
    expect(html).toContain("波浪放大");
    expect(html).not.toContain("Codex 任务");
    expect(html).not.toContain("远程连接");
  });

  it("retains all three status settings on macOS", () => {
    const html = render("MacIntel");
    expect(html).toContain("项目状态");
    expect(html).toContain("Codex 任务");
    expect(html).toContain("远程连接");
  });
});
