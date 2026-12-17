import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BUILTIN_FEATURES } from "@/builtins/catalog";
import { ActionIcon } from "@/components/ActionIcon";
import { BuiltinIcon } from "@/components/BuiltinIcon";
import { PetRadialMenu } from "@/entry/PetRadialMenu";
import { buildPetMenuItems } from "@/entry/petLayout";
import { IconSkinContext } from "./iconSkin";
import { hasLauncherIcon, LauncherIcon } from "./LauncherIcon";
import {
  ACTION_ICON_COMPONENTS,
  BUILTIN_ICON_COMPONENTS,
  CloseIcon,
  ClipboardIcon,
  FavoriteIcon,
  FolderIcon,
  IconBase,
  PinIcon,
  PixelPetIcon,
  SearchIcon,
} from "./index";

describe("IconBase", () => {
  it("uses the 24px icon contract", () => {
    const html = renderToStaticMarkup(
      <IconBase size={20}>
        <path d="M4 4h16v16H4z" />
      </IconBase>,
    );

    expect(html).toContain('width="20"');
    expect(html).toContain('height="20"');
    expect(html).toContain('viewBox="0 0 24 24"');
    expect(html).toContain('fill="none"');
    expect(html).toContain('stroke="currentColor"');
    expect(html).toContain('stroke-width="1.8"');
    expect(html).toContain('stroke-linecap="round"');
    expect(html).toContain('stroke-linejoin="round"');
    expect(html).toContain('aria-hidden="true"');
  });

  it("renders accessible titles when provided", () => {
    const html = renderToStaticMarkup(<FolderIcon title="Folder" decorative={false} />);

    expect(html).toContain('role="img"');
    expect(html).toContain("<title>Folder</title>");
    expect(html).not.toContain('aria-hidden="true"');
  });
});

describe("icon categories", () => {
  it.each(["minimal", "classic"] as const)("uses the %s skin outside the keyboard while keeping original artwork", skin => {
    const markup = renderToStaticMarkup(
      <IconSkinContext.Provider value={skin}>
        <BuiltinIcon feature="clipboard" title="剪贴板历史" />
        <ActionIcon action={{ type: "folder", target: "/demo", name: "目录" }} size={28} />
        <PetRadialMenu open activeItemKey={null} onActiveItemChange={() => {}} onActivateItem={() => {}}
          items={buildPetMenuItems([{ type: "builtin", name: "快捷记忆", feature: "quickmemory" }])} />
        <ActionIcon action={{ type: "plugin", pluginId: "demo", actionId: "show", name: "Demo", icon: "/demo.svg" }} searchResult />
      </IconSkinContext.Provider>,
    );
    expect(markup).toContain("<title>剪贴板历史</title>");
    expect(markup).toContain('src="/demo.svg"');
    expect(markup).not.toContain('data-glyph="plugin"');
    for (const kind of ["clipboard", "folder", "quickmemory", "keyboard"]) {
      expect(markup.includes(`data-glyph="${kind}"`)).toBe(skin === "minimal");
    }
  });

  it("renders each launcher symbol at small sizes in both skins", () => {
    const kinds = [...Object.keys(ACTION_ICON_COMPONENTS), ...Object.keys(BUILTIN_FEATURES), "search", "keyboard"];
    for (const kind of kinds) {
      if (!hasLauncherIcon(kind)) throw Error(`Missing launcher icon: ${kind}`);
      const minimal = renderToStaticMarkup(<LauncherIcon kind={kind} size={16} skin="minimal" />);
      const classic = renderToStaticMarkup(<LauncherIcon kind={kind} size={16} skin="classic" />);
      for (const html of [minimal, classic]) {
        expect(html).toContain('width="16"');
        expect(html).toContain('viewBox="0 0 24 24"');
        expect(html).toContain('aria-hidden="true"');
        expect(html).toMatch(/<(path|circle|rect) /);
      }
      expect(minimal).toContain(`data-glyph="${kind}"`);
      expect(classic).not.toContain("minimal-icon");
    }
    expect(hasLauncherIcon("unknown")).toBe(false);
  });

  it("exports action icon components for every action type", () => {
    expect(Object.keys(ACTION_ICON_COMPONENTS)).toEqual([
      "app",
      "folder",
      "file",
      "url",
      "ssh",
      "script",
      "project_task",
      "system",
      "builtin",
      "plugin",
      "workflow",
      "capability",
    ]);
  });

  it("exports builtin icon components for every builtin feature", () => {
    expect(Object.keys(BUILTIN_ICON_COMPONENTS).sort()).toEqual(Object.keys(BUILTIN_FEATURES).sort());
  });

  it("renders entry and control icons through IconBase", () => {
    const html = renderToStaticMarkup(
      <>
        <SearchIcon size={16} />
        <PixelPetIcon size={28} />
        <CloseIcon size={32} />
        <PinIcon size={32} />
        <FavoriteIcon size={32} filled />
      </>,
    );

    expect(html.match(/viewBox="0 0 24 24"/g)).toHaveLength(5);
    expect(html).toContain('width="16"');
    expect(html).toContain('width="28"');
    expect(html).toContain('width="32"');
  });

  it("applies semantic default colors while allowing explicit overrides", () => {
    const colored = renderToStaticMarkup(
      <>
        <ClipboardIcon />
        <SearchIcon />
        <FolderIcon color="#ffffff" />
      </>,
    );

    expect(colored).toContain('color="#22d3ee"');
    expect(colored).toContain('color="#93c5fd"');
    expect(colored).toContain('color="#ffffff"');
    expect(colored).not.toContain('color="#fbbf24"');
  });
});
