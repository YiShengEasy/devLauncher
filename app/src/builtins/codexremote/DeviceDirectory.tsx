import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowDownWideNarrow, Monitor, Search, Smartphone, Star } from "lucide-react";
import { Button, Input, Select } from "@/components/ui/controls";
import type { Group } from "./ConnectGroup";
import { t } from "@/i18n";

type Entry = {
  id: string;
  name: string;
  createdAt: number;
  lastSeen?: number | null;
  guest?: boolean;
  desktopConnected?: boolean;
  desktop?: boolean;
  readOnly?: boolean;
  groupBinding?: string;
  peer?: NonNullable<Group["devices"]>[number];
  shortId?: string;
};

// Only the authenticated directory can link a pairing to a peer. A matching
// display name or short ID is insufficient, even when there is only one match.
export function officeRoster(devices: Entry[], group: Group | undefined, now: number): Entry[] {
  if (!group?.enabled || !group.id || group.locked || group.pending ||
      (group.expiresAt != null && group.expiresAt <= now)) return devices;
  const rows = new Map(devices.map(d => [d.id, d]));
  for (const peer of group.devices ?? []) {
    if (peer.id === group.id || peer.pending || !(peer.expiresAt > now)) continue;
    const pairing = peer.localId ? rows.get(peer.localId) :
      devices.find(d => d.groupBinding === group.id + "." + peer.id);
    if (pairing) rows.set(pairing.id, { ...pairing, peer });
    else {
      const id = "peer:" + group.id + ":" + peer.id;
      rows.set(id, { id, peer, shortId: peer.id.slice(0, 6), name: peer.name, createdAt: 0, lastSeen: peer.lastSeen });
    }
  }
  return Array.from(rows.values());
}

function shortId(d: Entry) {
  return d.shortId ?? d.id.slice(0, 6);
}

// Public pairing IDs only. A favorite never changes the device's trust or access.
const key = "devlauncher.remote.favorites.v1";
function readFavorites(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(saved)) return saved.filter(id => typeof id === "string").slice(0, 100);
  } catch { /* Preferences are optional. */ }
  return [];
}

export function listedDevices<D extends Entry>(devices: D[], query: string, order: string, favorites: string[]) {
  const term = query.trim().toLowerCase();
  return devices.filter(d => !term || d.name.toLowerCase().includes(term) ||
    shortId(d).toLowerCase().includes(term)).sort((a, b) => {
    if (order === "activity") return (b.lastSeen ?? 0) - (a.lastSeen ?? 0) || b.createdAt - a.createdAt;
    if (order === "paired") return b.createdAt - a.createdAt;
    return Number(favorites.includes(b.id)) - Number(favorites.includes(a.id));
  });
}

export function DeviceDirectory<D extends Entry>({ devices, children, split }: {
  split?: {
    selected?: string;
    anytimeIds?: ReadonlySet<string>;
    onSelect: (id: string) => void;
    roster?: Entry[];
    groupOnline?: boolean;
    detail?: ReactNode;
    pairing: ReactNode;
    actions: ReactNode;
  };
  devices: D[];
  children: (device: D, star: ReactNode, clearSearch: () => void) => ReactNode;
}) {
  const [query, setQuery] = useState("");
  const [order, setOrder] = useState("favorites");
  const [favorites, setFavorites] = useState(readFavorites);
  const entries = split?.roster ?? devices;
  const pane = useRef<HTMLDivElement>(null);
  const pairing = Boolean(split?.pairing);
  useEffect(() => {
    if (pane.current) pane.current.scrollTop = 0;
  }, [split?.selected, pairing]);
  const search = t("搜索设备名或短 ID", "Search name or short ID");
  function toggle(id: string) {
    const next = favorites.includes(id) ? favorites.filter(value => value !== id) : [id, ...favorites].slice(0, 100);
    setFavorites(next);
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* Keep window-local choices. */ }
  }
  const clearSearch = () => setQuery("");
  const controls = (split || devices.length > 1 || query) && <div className="cr-directory-tools">
    <label className="cr-search">
      <Search size={15} aria-hidden />
      <Input type="search" aria-label={search} placeholder={split ? t("搜索设备", "Search devices") : search}
        value={query} onChange={event => setQuery(event.target.value)} />
    </label>
    <div className="cr-sort">
      {split && <ArrowDownWideNarrow size={16} aria-hidden />}
      <Select aria-label={t("设备排序", "Sort devices")} value={order} onValueChange={setOrder}
        style={{ width: "auto" }} options={[
          { value: "favorites", label: t("收藏优先", "Favorites first") },
          { value: "activity", label: t("最近活动", "Recent activity") },
          { value: "paired", label: t("最近配对", "Recently paired") },
        ]} />
    </div>
  </div>;
  const empty = <p role="status">{t("没有匹配的设备", "No matching devices")}</p>;
  function favorite(device: Entry) {
    const starred = favorites.includes(device.id);
    const label = t("收藏设备", "Favorite device") + " · " + device.name + " · " + shortId(device);
    return <Button variant="ghost" density="compact" className="cr-star" title={label}
      aria-pressed={starred} aria-label={label} onClick={() => toggle(device.id)}>
      <Star size={15} fill={starred ? "currentColor" : "none"} />
    </Button>;
  }
  if (!split) {
    const visible = listedDevices(devices, query, order, favorites);
    return <>{controls}{!visible.length && !!devices.length && empty}{visible.map(device =>
      <Fragment key={device.id}>{children(device, favorite(device), clearSearch)}</Fragment>)}</>;
  }
  const visible = listedDevices<Entry>(entries, query, order, favorites);

  // Filtering and sorting must never retarget an open permission editor.
  const current = devices.find(d => d.id === split.selected);
  const heading = t("我的设备", "My devices");
  return <>
    <aside className="cr-rail" aria-label={heading}>
      <div className="cr-rail-label">{heading} <span>{entries.length}</span></div>
      {controls}
      <div className="cr-roster">
        {!visible.length && !!entries.length && empty}
        {!entries.length && <p>{t("还没有设备", "No devices yet")}</p>}
        {visible.map(d => {
          const Icon = deviceIcon(d);
          const label = d.name + " · " + shortId(d);
          return <div key={d.id} className="cr-contact" data-selected={!split.pairing && d.id === split.selected}>
            <Button variant="plain" density="plain" aria-label={t("管理", "Manage") + " · " + label}
              aria-pressed={!split.pairing && d.id === split.selected} onClick={() => split.onSelect(d.id)}>
              <Icon size={20} aria-hidden />
              <span><b>{d.name}</b>
                <small>{shortId(d)} · {d.desktopConnected ? t("已连接", "Connected") :
                  d.peer ? !split.groupOnline ? t("状态未知", "Unknown") : d.peer.online ? t("在线", "Online") : t("离线", "Offline") :
                  split.anytimeIds?.has(d.id) ? t("随时连接", "Anytime") : d.desktop ? t("远控", "Control") :
                  d.readOnly ? t("只读", "Read only") : t("可操作", "Control")}</small>
              </span>
            </Button>
            {favorite(d)}
          </div>;
        })}
      </div>
      <div className="cr-rail-actions">{split.actions}</div>
    </aside>
    <div className="cr-pane" ref={pane}>
      {split.detail}
      {split.pairing || (current && children(current, null, clearSearch))}
    </div>
  </>;
}

export function deviceIcon(device: Entry) {
  return /android|iphone|ios|mobile/i.test(device.name) ? Smartphone : Monitor;
}

export function DeviceActivity({ device }: { device: Entry }) {
  const date = (ms: number) => new Date(ms).toLocaleString(t("zh-CN", "en-US"),
    { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  return <p className="cr-activity">
    {device.desktopConnected && <b className="cr-ok">{t("桌面已连接", "Desktop connected")}</b>}
    {!!device.lastSeen && <span>{t("最近活动 ", "Last active ")}{date(device.lastSeen)}</span>}
    <span>{t("配对 ", "Paired ")}{date(device.createdAt)}</span>
    {!device.guest && <span>{t("到期 ", "Expires ")}{date(device.createdAt + 7 * 86400000)}</span>}
  </p>;
}
