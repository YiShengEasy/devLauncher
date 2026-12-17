import type { ReactElement } from "react";
import type { ActionType, BuiltinFeature, ThemeConfig } from "@/types/actions";
import { ACTION_ICON_COMPONENTS } from "./actionIcons";
import { BUILTIN_ICON_COMPONENTS } from "./builtinIcons";
import { KeyboardIcon, SearchIcon } from "./entryIcons";
import { IconBase } from "./IconBase";
import "./launcherIcon.css";

type IconKind = ActionType | BuiltinFeature | "search" | "keyboard";

// Keep the same silhouettes on dark keys, the black island and the settings preview.
const paper = "var(--glyph-paper, #e2ebf7)";
const ink = "var(--glyph-ink, #142033)";
const blue = "var(--glyph-blue, #81bcff)";
const mint = "var(--glyph-mint, #6ce0c1)";
const amber = "var(--glyph-amber, #ffca70)";
const red = "var(--glyph-red, #ff717d)";

const frame = (
  <path d="M3 8V5a2 2 0 0 1 2-2h3m8 0h3a2 2 0 0 1 2 2v3m0 8v3a2 2 0 0 1-2 2h-3m-8 0H5a2 2 0 0 1-2-2v-3"
    stroke={paper} fill="none" />
);

const glyphs = {
  app: (
    <g fill={blue}>
      <rect x="2.5" y="3" width="8" height="8" rx="2" />
      <rect x="2.5" y="13.5" width="8" height="8" rx="2" />
      <rect x="13" y="13.5" width="8" height="8" rx="2" />
      <rect x="13.5" y="2.5" width="8" height="8" rx="2" transform="rotate(15 17.5 6.5)" fill={paper} />
    </g>
  ),
  folder: (
    <>
      <path d="M2 10V6a2 2 0 0 1 2-2h5l2.5 2.5H20a2 2 0 0 1 2 2V10Z" fill="#d38b39" />
      <rect x="4" y="8" width="16" height="5" rx="1" fill="#fff0cb" />
      <path d="M1.5 11.5c-.1-1 .6-1.5 1.5-1.5h18c.9 0 1.6.5 1.5 1.5l-1 7a2 2 0 0 1-2 1.5h-15a2 2 0 0 1-2-1.5Z" fill={amber} />
    </>
  ),
  file: (
    <>
      <path d="M5 4.5A2.5 2.5 0 0 1 7.5 2H14l5 5v12.5a2.5 2.5 0 0 1-2.5 2.5h-9A2.5 2.5 0 0 1 5 19.5Z" />
      <path d="M13 2v4a2 2 0 0 0 2 2h4V7l-5-5Z" fill={blue} />
      <path d="M9 12h6m-6 4h4" stroke={ink} strokeWidth="1.8" />
    </>
  ),
  url: (
    <g fill="none" strokeWidth="2.8">
      <path d="m13 6 2-2a4 4 0 1 1 5 6l-3 3a4 4 0 0 1-6 0" stroke={blue} />
      <path d="m11 18-2 2a4 4 0 1 1-5-6l3-3a4 4 0 0 1 6 0" stroke={paper} />
    </g>
  ),
  builtin: (
    <>
      <path d="M8 7V5a1.5 1.5 0 0 1 1.5-1.5h5A1.5 1.5 0 0 1 16 5v2" stroke={paper} fill="none" />
      <rect x="2" y="6" width="20" height="14.5" rx="3" fill={mint} />
      <path d="M2 12h20" stroke={ink} strokeWidth="1.8" />
      <rect x="10" y="10" width="4" height="5" rx="1" fill={ink} />
    </>
  ),
  ssh: (
    <>
      <rect x="2" y="3" width="20" height="8" rx="2.5" fill={blue} />
      <rect x="2" y="13" width="20" height="8" rx="2.5" />
      <path d="M6 7h.5M6 17h.5" stroke={ink} strokeWidth="2.8" />
    </>
  ),
  script: (
    <g fill="none" strokeWidth="2.5">
      <path d="m7 7-5 5 5 5m10-10 5 5-5 5" stroke={paper} />
      <path d="m14 4-4 16" stroke={mint} />
    </g>
  ),
  system: (
    <g stroke={paper}>
      <circle cx="12" cy="12" r="5.6" fill="none" strokeWidth="4" />
      <path d="M12 3v2m0 14v2M3 12h2m14 0h2M5.6 5.6 7 7m10 10 1.4 1.4m-12.8 0L7 17M17 7l1.4-1.4" strokeWidth="3.6" />
    </g>
  ),
  plugin: (
    <path fill={blue} d="M5 4h4a3 3 0 1 1 6 0h3a2 2 0 0 1 2 2v3a3 3 0 1 0 0 6v4a2 2 0 0 1-2 2h-3a3 3 0 1 0-6 0H5a2 2 0 0 1-2-2v-4a3 3 0 1 0 0-6V6a2 2 0 0 1 2-2Z" />
  ),
  workflow: (
    <>
      <path d="M12 6v6m-7 5v-5h14v5" fill="none" stroke={paper} />
      <rect x="8" y="2" width="8" height="7" rx="2" fill={blue} />
      <rect x="1.5" y="15" width="7" height="7" rx="2" fill={blue} />
      <rect x="15.5" y="15" width="7" height="7" rx="2" fill={blue} />
    </>
  ),
  capability: <path fill={mint} d="M12 1Q14 10 23 12Q14 14 12 23Q10 14 1 12Q10 10 12 1Z" />,
  project_task: (
    <>
      <path d="M5 4v17" stroke={paper} />
      <path d="M5 3h14q2 0 1 1.5L17 9l3 4.5q1 1.5-1 1.5H5Z" fill={amber} />
    </>
  ),
  operations: (
    <g fill={blue}>
      <rect x="2" y="3.5" width="7" height="17" rx="2" />
      <rect x="11" y="3.5" width="11" height="6" rx="2" fill={paper} />
      <rect x="11" y="11.5" width="11" height="9" rx="2" />
    </g>
  ),
  projecttasks: (
    <>
      <circle cx="12" cy="12" r="10" fill={mint} />
      <path d="m7.5 12 3 3 6-6" stroke={ink} fill="none" strokeWidth="2.6" />
    </>
  ),
  terminal: (
    <>
      <rect x="1.5" y="3.5" width="21" height="17" rx="3.5" fill={mint} />
      <path d="m6.5 8.5 3.5 3.5-3.5 3.5m6.5 0h4.5" fill="none" stroke={ink} />
    </>
  ),
  screenshot: (
    <>
      {frame}
      <rect x="6.5" y="7.5" width="11" height="9" rx="1.8" fill={blue} />
    </>
  ),
  screenrecord: (
    <>
      <circle cx="12" cy="12" r="9" fill="none" stroke={paper} />
      <circle cx="12" cy="12" r="5.4" fill={red} />
    </>
  ),
  screenshotai: (
    <>
      {frame}
      <path d="M12 4.5Q13 11 19.5 12Q13 13 12 19.5Q11 13 4.5 12Q11 11 12 4.5Z" fill={amber} />
    </>
  ),
  clipboard: (
    <>
      <rect x="4" y="4" width="16" height="18" rx="3" />
      <rect x="8" y="1.5" width="8" height="5" rx="2" fill={blue} />
      <path d="M8.5 11.5h7m-7 4h5" stroke={ink} strokeWidth="2" />
    </>
  ),
  filehub: (
    <>
      <rect x="1.5" y="3.5" width="21" height="5" rx="1.5" />
      <path d="M3 10h18v8a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3Z" fill={amber} />
      <path d="M10 14h4" stroke={ink} />
    </>
  ),
  quickmemory: (
    <path d="M13 2 4.5 13H11l-1 9L20 10h-7.5L15 2Z" stroke={amber} fill={amber} strokeWidth="1.8" />
  ),
  json: (
    <g fill="none" strokeWidth="2.5">
      <path d="M8 3Q5 3 5 6v3q0 2-3 3 3 1 3 3v3q0 3 3 3M16 3q3 0 3 3v3q0 2 3 3-3 1-3 3v3q0 3-3 3" stroke={blue} />
      <path d="M12 9v.1m0 5.8v.1" stroke={paper} strokeWidth="3" />
    </g>
  ),
  codexremote: (
    <>
      <rect x="5" y="1.5" width="14" height="21" rx="3" fill={mint} />
      <path d="m10 7 3.5 3.5L10 14m.5 5h3" stroke={ink} fill="none" />
    </>
  ),
  remotedesk: (
    <>
      <path d="M12 17v4m-4 0h8" stroke={paper} />
      <rect x="1.5" y="3" width="21" height="14" rx="3" fill={blue} />
      <path d="M8 10h8m-3-3 3 3-3 3" stroke={ink} fill="none" strokeWidth="2" />
    </>
  ),
  totp: (
    <>
      <path d="m12 1.5 9 3.3v6.1q0 7.5-9 11.6-9-4.1-9-11.6V4.8Z" fill={mint} />
      <circle cx="12" cy="10" r="2.8" fill={ink} />
      <path d="M12 11v4" stroke={ink} strokeWidth="2.6" />
    </>
  ),
  webaccounts: (
    <g fill="none" stroke={amber} strokeWidth="3.4">
      <circle cx="8" cy="8" r="5" />
      <path d="m12 12 8 8m-3-3 3-3" />
    </g>
  ),
  search: (
    <g fill="none" strokeWidth="3">
      <path d="m15 15 6 6" stroke={blue} />
      <circle cx="10" cy="10" r="7" stroke={paper} />
    </g>
  ),
  keyboard: (
    <>
      <rect x="1" y="4.5" width="22" height="15" rx="3" />
      <path d="M5.5 10h.1m4.2 0h.1m4.2 0h.1m4.2 0h.1M8 14.5h8" stroke={ink} />
    </>
  ),
} satisfies Record<IconKind, ReactElement>;

export function hasLauncherIcon(kind: string): kind is IconKind {
  return Object.hasOwn(glyphs, kind);
}

const classicIcons = {
  ...ACTION_ICON_COMPONENTS,
  ...BUILTIN_ICON_COMPONENTS,
  search: SearchIcon,
  keyboard: KeyboardIcon,
};

export interface LauncherIconProps {
  kind: IconKind;
  size: number;
  skin: ThemeConfig["iconSkin"];
  title?: string;
}

export function LauncherIcon({ kind, size, skin, title }: LauncherIconProps) {
  if (skin === "classic") {
    const Icon = classicIcons[kind];
    return <Icon className="launcher-icon" size={size} title={title} decorative={!title} />;
  }
  return (
    <IconBase size={size} className="launcher-icon minimal-icon" data-glyph={kind} title={title} decorative={!title}
      fill={paper} stroke="none" strokeWidth={2.25} pointerEvents="none" display="block">
      {glyphs[kind]}
    </IconBase>
  );
}
