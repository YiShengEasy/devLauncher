import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ProjectEditor } from "./ProjectEditor";
import { PREVIEW_DESKTOP, PREVIEW_WORKFLOWS } from "./preview";

function renderEditor(workflows = PREVIEW_WORKFLOWS) {
  const { projects } = PREVIEW_DESKTOP;
  return renderToStaticMarkup(<ProjectEditor initial={projects[0]} projects={projects}
    workflows={workflows} preview checks={false} canRemove onRemove={vi.fn()}
    onSave={vi.fn()} onClose={vi.fn()} onImport={vi.fn()} onSteps={vi.fn()} />);
}

describe("project form controls", () => {
  it("prefills a dropped folder as a new unsaved project", () => {
    const html = renderToStaticMarkup(<ProjectEditor directory="/tmp/Shop UI" projects={[]}
      workflows={[]} preview checks={false} canRemove={false} onRemove={vi.fn()}
      onSave={vi.fn()} onClose={vi.fn()} onImport={vi.fn()} onSteps={vi.fn()} />);
    expect(html).toContain('value="/tmp/Shop UI"');
    expect(html).toContain('value="Shop UI"');
    expect(html).not.toContain("移除项目");
  });

  it("labels the environment selectors separately and only submits with Save", () => {
    const html = renderEditor();
    expect(html).toContain('aria-label="运行工作流 · 本地"');
    expect(html).toContain('aria-label="运行工作流 · 测试"');
    expect(html).toContain('aria-label="默认启动方案"');
    expect(html).toContain("测试与构建");
    expect(html.match(/<button\b[^>]*type="submit"[^>]*>/g)).toHaveLength(1);
    expect(html).toMatch(/<button\b[^>]*type="submit"[^>]*>保存<\/button>/);
  });

  it("preserves the missing workflow label when a saved binding no longer exists", () => {
    const html = renderEditor(PREVIEW_WORKFLOWS.filter(item => item.id !== "extra-0"));
    expect(html).toContain("绑定的工作流已不存在");
  });
});
