import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BuiltinPicker } from "@/components/BuiltinPicker";
import { BuiltinIcon } from "@/components/BuiltinIcon";
import { BUILTIN_FEATURES, BUILTIN_GROUPS, QUICK_BUILTINS, type BuiltinFeature } from "./catalog";
import { findPlugin } from "./_registry";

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

  it("keeps each binding in one group with a matching window route", () => {
    const ids = BUILTIN_GROUPS.flatMap(group => group.features);
    expect(ids.sort()).toEqual(Object.keys(BUILTIN_FEATURES).sort());
    for (const feature of ids) {
      expect(BUILTIN_FEATURES[feature].id).toBe(feature);
      expect(findPlugin(feature)?.manifest).toBe(BUILTIN_FEATURES[feature]);
    }
  });

  it("puts the workbench first without filling the quick list with every tool", () => {
    expect(QUICK_BUILTINS[0]).toBe("operations");
    expect(QUICK_BUILTINS.length).toBeLessThanOrEqual(6);
    expect(new Set(QUICK_BUILTINS).size).toBe(QUICK_BUILTINS.length);
    expect(BUILTIN_FEATURES.operations.keywords).toContain("运维桌面");
  });

  it.each(["operations", "screenshotai", "totp"] as const)("shows the saved %s selection and all groups", value => {
    const html = renderToStaticMarkup(<BuiltinPicker value={value} onChange={() => {}} />);
    for (const group of BUILTIN_GROUPS) expect(html).toContain(group.name);
    const selected = html.match(/<input[^>]*checked[^>]*>/g);
    expect(selected).toHaveLength(1);
    expect(selected?.[0]).toContain(`value="${value}"`);
    expect(html).toContain(`<strong>${BUILTIN_FEATURES[value].name}</strong>`);
  });
});
