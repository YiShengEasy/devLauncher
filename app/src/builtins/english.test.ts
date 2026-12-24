import { describe, expect, it, vi } from "vitest";
import { BUILTIN_MEMORY_ITEMS } from "./quickmemory/data";
import { buildRunmeRefactorPrompt } from "./projecttasks/prompt";
import { toneMeta } from "./screenshotai/reportAnnotations";

vi.mock("../i18n", () => ({ locale: "en", t: (_zh: string, en: string) => en }));

describe("English built-in content", () => {
  it("localizes examples and retains executable values", () => {
    for (const item of BUILTIN_MEMORY_ITEMS) {
      expect(item.title + item.detail).not.toMatch(/[一-龥]/);
    }
    expect(BUILTIN_MEMORY_ITEMS.find(item => item.id === "linux-ls")?.value).toBe("ls -lah");
    expect(toneMeta.problem.label).toBe("Issue");
  });

  it("keeps the original project name and safety guidance in the English prompt", () => {
    const prompt = buildRunmeRefactorPrompt({ root: "/my project", projectName: "我的项目", scannedFiles: 5, taskCount: 1 });
    expect(prompt).toContain("Name: 我的项目");
    expect(prompt).toContain('runme list --json --project "/my project"');
    expect(prompt).toContain("Do not publish, deploy, migrate");
    expect(prompt).toContain("Leave changes uncommitted");
  });
});
