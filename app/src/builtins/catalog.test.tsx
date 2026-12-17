import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { BuiltinPicker } from "@/components/BuiltinPicker";
import { BuiltinIcon } from "@/components/BuiltinIcon";
import { SearchPanel } from "@/entry/SearchPanel";
import { buildBuiltinActionRecords, searchActionRecords } from "@/launcher/actionIndex";
import { BUILTIN_FEATURES, BUILTIN_GROUPS, QUICK_BUILTINS, type BuiltinFeature } from "./catalog";
import { findPlugin } from "./_registry";

vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "search" }) }));

const secondary = ["projecttasks", "screenshotai", "webaccounts"] as const;
const records = buildBuiltinActionRecords(Object.values(BUILTIN_FEATURES));

describe("builtin catalog", () => {
  it("lets users replace a retired binding without listing it or picking a default", () => {
    const saved = "projectcanvas" as BuiltinFeature;
    expect(findPlugin(saved)).toBeUndefined();
    expect(QUICK_BUILTINS).not.toContain(saved);
    const html = renderToStaticMarkup(<BuiltinPicker value={saved} onChange={() => {}} />);
    expect(html).not.toContain(saved);
    expect(html).not.toContain("checked");
    expect(html).toContain("请选择新的内置工具");
    expect(renderToStaticMarkup(<BuiltinIcon feature={saved} />)).toContain("<svg");
  });

  it("keeps every window route registered but leaves secondary tools out of browsing", () => {
    const ids = BUILTIN_GROUPS.flatMap(group => group.features);
    expect([...ids, ...secondary].sort()).toEqual(Object.keys(BUILTIN_FEATURES).sort());
    for (const feature of [...ids, ...secondary]) {
      expect(BUILTIN_FEATURES[feature].id).toBe(feature);
      expect(findPlugin(feature)?.manifest).toBe(BUILTIN_FEATURES[feature]);
    }
    const browser = renderToStaticMarkup(<SearchPanel records={records} quickActions={[]} query=""
      recentResults={null} loading={false} executing={false} error="" onQueryChange={() => {}}
      onExecute={() => {}} onClose={() => {}} />);
    const picker = renderToStaticMarkup(<BuiltinPicker value="operations" onChange={() => {}} />);
    for (const id of secondary) {
      expect(QUICK_BUILTINS).not.toContain(id);
      expect(browser).not.toContain(`data-result-id="builtin:${id}"`);
      expect(picker).not.toContain(`value="${id}"`);
    }
    expect(browser).toContain('data-result-id="builtin:operations"');
    for (const filter of ["最近项目", "最近失败", "最近文件"]) expect(browser).toContain(filter);
  });

  it.each([
    ["项目任务", "projecttasks"],
    ["截图问题报告", "screenshotai"],
    ["网页账号", "webaccounts"],
    ["网页账号说明", "webaccounts"],
    ["Chrome 扩展", "webaccounts"],
    ["快捷记忆", "quickmemory"],
    ["命令速查", "quickmemory"],
  ])("opens the matching tool directly when searching for %s", (query, feature) => {
    expect(searchActionRecords(records, query)[0]?.record.builtinFeature).toBe(feature);
  });

  it("puts the workbench first without filling the quick list with every tool", () => {
    expect(QUICK_BUILTINS[0]).toBe("operations");
    expect(QUICK_BUILTINS.length).toBeLessThanOrEqual(6);
    expect(new Set(QUICK_BUILTINS).size).toBe(QUICK_BUILTINS.length);
    expect(BUILTIN_FEATURES.operations.keywords).toContain("运维桌面");
  });

  it.each(["operations", ...secondary, "totp"] as const)("shows the saved %s selection and all groups", value => {
    const html = renderToStaticMarkup(<BuiltinPicker value={value} onChange={() => {}} />);
    for (const group of BUILTIN_GROUPS) expect(html).toContain(group.name);
    const selected = html.match(/<input[^>]*checked[^>]*>/g);
    expect(selected).toHaveLength(1);
    expect(selected?.[0]).toContain(`value="${value}"`);
    expect(html).toContain(`<strong>${BUILTIN_FEATURES[value].name}</strong>`);
    for (const id of secondary) {
      if (id !== value) expect(html).not.toContain(`value="${id}"`);
    }
  });
});
