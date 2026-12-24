import { useState } from "react";
import type { ReactNode } from "react";
import { actionDisplayName, type Action, type ActionType, type ScriptAction } from "@/types/actions";
import { catalogFeature } from "@/builtins/catalog";
import { useKeyboardStore } from "@/store/useKeyboardStore";
import { BuiltinIcon } from "@/components/BuiltinIcon";
import { LauncherIcon, hasLauncherIcon } from "@/icons/LauncherIcon";
import { useIconSkin } from "@/icons/iconSkin";
import { appIconTarget, supportsSiteCache, websiteOrigin } from "@/icons/actionImages";
import { SystemCommandIcon } from "@/icons/SystemCommandIcon";
import { ACTION_ICON_COMPONENTS } from "@/icons";
import type { IconComponent } from "@/icons";
import { iconColors } from "@/icons/palette";
import { actionIconAccent, actionIconMonogram } from "./actionIconIdentity";

const TYPE_ICONS: Record<ActionType, IconComponent> = ACTION_ICON_COMPONENTS;

function IconTile({
  children,
  size,
  accent,
  label,
}: {
  children: ReactNode;
  size: number;
  accent: string;
  label: string;
}) {
  return (
    <div
      className="action-icon-tile"
      aria-hidden="true"
      title={label}
      style={{
        width: size,
        height: size,
        display: "grid",
        placeItems: "center",
        position: "relative",
        flexShrink: 0,
        overflow: "hidden",
        borderRadius: Math.max(5, size * 0.25),
        color: accent,
        border: `1px solid ${accent}48`,
        background: [
          `radial-gradient(circle at 28% 18%, ${accent}35, transparent 52%)`,
          "linear-gradient(145deg, rgba(255,255,255,0.13), rgba(255,255,255,0.035))",
        ].join(", "),
        boxShadow: [
          "inset 0 1px 0 rgba(255,255,255,0.16)",
          "inset 0 -1px 0 rgba(0,0,0,0.18)",
          `0 3px 8px ${accent}20`,
        ].join(", "),
      }}
    >
      {children}
    </div>
  );
}

function ImageTile({ src, size, onError }: { src: string; size: number; onError: () => void }) {
  return (
    <div style={{ width: size, height: size, flexShrink: 0 }} aria-hidden="true">
      <img className="launcher-icon" src={src} width={size} height={size} draggable={false}
        style={{ display: "block", height: "100%", objectFit: "contain" }}
        referrerPolicy="no-referrer" onError={onError} alt="" />
    </div>
  );
}

function IdentityIcon({
  action,
  Icon,
  size,
  keyboard,
}: {
  action: Action;
  Icon: IconComponent;
  keyboard?: boolean;
  size: number;
}) {
  const accent = actionIconAccent(action);
  const monogram = actionIconMonogram(action);
  const showTypeMark = !keyboard && size >= 24;

  return (
    <IconTile size={size} accent={accent} label={actionDisplayName(action)}>
      <span
        className="launcher-icon"
        style={{
          color: "rgba(255,255,255,0.95)",
          fontSize: Math.max(8, size * 0.38),
          fontWeight: 760,
          lineHeight: 1,
          letterSpacing: 0,
          textShadow: "0 1px 3px rgba(0,0,0,0.52)",
        }}
      >
        {monogram}
      </span>
      {showTypeMark && (
        <span
          aria-hidden="true"
          style={{
            position: "absolute",
            right: 2,
            bottom: 2,
            width: Math.max(9, size * 0.34),
            height: Math.max(9, size * 0.34),
            borderRadius: Math.max(3, size * 0.1),
            display: "grid",
            placeItems: "center",
            color: accent,
            background: "rgba(8,12,20,0.82)",
            border: "1px solid rgba(255,255,255,0.13)",
          }}
        >
          <Icon size={Math.max(7, size * 0.24)} color={accent} decorative />
        </span>
      )}
    </IconTile>
  );
}

function SemanticIcon({
  action,
  size,
  accent,
  children,
}: {
  action: Action;
  size: number;
  accent: string;
  children: ReactNode;
}) {
  return (
    <IconTile size={size} accent={accent} label={actionDisplayName(action)}>
      <span aria-hidden="true" style={{ display: "grid", placeItems: "center", color: accent }}>
        {children}
      </span>
    </IconTile>
  );
}

interface ActionIconProps {
  action: Action;
  size?: number;
  imageSize?: number;
  keyboard?: "labeled" | "icons";
  searchResult?: boolean;
}

export function ActionIcon({ action, size = 36, imageSize = size, keyboard, searchResult }: ActionIconProps) {
  const Icon = TYPE_ICONS[action.type];
  const skin = useIconSkin();
  const plain = skin === "minimal" || searchResult;
  const path = action.type === "app" ? appIconTarget(action) : undefined;
  const origin = action.type === "url" ? websiteOrigin(action.target) : null;
  const cached = useKeyboardStore(state => {
    if (path) return state.appIcons[path];
    if (origin) return state.favicons[origin];
    if (action.type === "plugin") return state.pluginIcons[action.pluginId];
  });
  const [failed, setFailed] = useState<string[]>([]);
  const artwork = path && cached ? `data:image/png;base64,${cached}` : cached;
  const direct = origin && !supportsSiteCache(origin) ? `${origin}/favicon.ico` : undefined;
  const sources = action.type === "plugin" ? [artwork, action.icon] : [action.icon, artwork, direct];
  const src = sources.find(value => value && !failed.includes(value));
  if (src) {
    return <ImageTile src={src} size={imageSize} onError={() => setFailed(prev => [...prev, src])} />;
  }

  if (plain) {
    const kind = action.type === "builtin" ? catalogFeature(action.feature) : action.type;
    if (hasLauncherIcon(kind)) {
      return (
        <div style={{ flexShrink: 0 }}>
          {action.type === "system" && skin === "minimal"
            ? <SystemCommandIcon command={action.command} size={size} />
            : <LauncherIcon skin={skin} kind={kind} size={size} />}
        </div>
      );
    }
  }

  // The keyboard already displays the action type on hover. Keep the small
  // fallback tile legible without putting a second icon over its initials.
  if (keyboard === "labeled" && !["builtin", "url", "app", "plugin"].includes(action.type)) {
    const accent = actionIconAccent(action);
    return <SemanticIcon action={action} size={size} accent={accent}>
      <Icon className="launcher-icon" size={size * 0.66} color={accent} decorative />
    </SemanticIcon>;
  }

  if (action.type === "builtin") {
    const feature = catalogFeature(action.feature);
    const accent = iconColors[feature as keyof typeof iconColors] ?? actionIconAccent(action);
    return (
      <SemanticIcon action={action} size={size} accent={accent}>
        <BuiltinIcon feature={feature} size={size * 0.68} />
      </SemanticIcon>
    );
  }

  if (action.type === "script" && (action as ScriptAction).shell === "terminal") {
    return (
      <SemanticIcon action={action} size={size} accent={iconColors.terminal}>
        <BuiltinIcon feature="terminal" size={size * 0.68} />
      </SemanticIcon>
    );
  }

  return <IdentityIcon action={action} Icon={Icon} size={size} keyboard={!!keyboard} />;
}
