import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Button, Input, Select, Switch, TextArea } from "./controls";
import { readOptions } from "./Select";

describe("desktop controls", () => {
  it("retains empty filter IDs, numeric values, mixed labels and conditional workflow groups", () => {
    const options = readOptions(<>
      <option value="">全部</option>
      <><option value={0} disabled>跳过</option><option value={2}>{2} 次</option></>
      {false && <option value="absent">不存在</option>}
      <option value="local" title="env.local">本地{true && "（默认）"}</option>
    </>);
    expect(options.map(o => [o.value, o.label])).toEqual([
      ["", "全部"], ["0", "跳过"], ["2", "2 次"], ["local", "本地（默认）"],
    ]);
    expect(options[1].disabled).toBe(true);
    expect(options[3].title).toBe("env.local");
  });

  it("displays the selected item before opening either menu", () => {
    for (const searchable of [false, true]) {
      const html = renderToStaticMarkup(
        <Select searchable={searchable} aria-label="环境" value={0} options={[{ value: "0", label: "本地" }]} />
      );
      expect(html).toContain('aria-label="环境"');
      expect(html).toContain("本地");
      expect(html).toContain('aria-expanded="false"');
      expect(html).toContain('type="button"');
    }
  });

  it("keeps action prompts distinct from empty-value filter options", () => {
    const html = renderToStaticMarkup(<Select aria-label="工具" value="">
      <option value="" disabled>连接</option>
      <option value="ssh">SSH</option>
    </Select>);
    expect(html).toContain(">连接</span>");
    expect(html).not.toMatch(/<button[^>]*disabled/);
  });

  it("exposes the checked state and accessible name of switches", () => {
    const html = renderToStaticMarkup(<Switch label="显示灵动岛" checked onCheckedChange={() => {}} />);
    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('aria-label="显示灵动岛"');
  });

  it("uses explicit submit buttons and preserves native field semantics", () => {
    const html = renderToStaticMarkup(<form>
      <Button density="compact">取消</Button>
      <Button type="submit" variant="primary">保存</Button>
      <Input type="number" min={1} max={10} defaultValue={5} required />
      <TextArea name="script" rows={3} defaultValue="npm test" />
      <Select aria-label="暂无项目" />
    </form>);
    expect(html.match(/type="submit"/g)).toHaveLength(1);
    expect(html).toContain('data-density="compact"');
    expect(html).toContain('data-variant="primary"');
    expect(html).toContain('min="1"');
    expect(html).toContain('required=""');
    expect(html).toMatch(/<textarea[^>]*rows="3"[^>]*>npm test<\/textarea>/);
    expect(html).toMatch(/<button[^>]*disabled/);
  });
});

it("routes desktop forms through the shared component library", () => {
  const sources = import.meta.glob<string>(["../../**/*.tsx", "!../../**/*.test.tsx"], {
    eager: true, query: "?raw", import: "default",
  });
  const exceptions = /\/(?:controls|MacWindowControls|WindowPinButton|PetEntryApp|PetRadialMenu|IslandEntryApp|BrowserPreviewApp|UiAuditPreviewApp)\.tsx$/;
  const nativeControls = Object.entries(sources)
    .filter(([path, code]) => !exceptions.test(path) && /<(?:button|input|select|textarea)\b/.test(code))
    .map(([path]) => path);
  expect(Object.keys(sources).length).toBeGreaterThan(0);
  expect(nativeControls).toEqual([]);
});
