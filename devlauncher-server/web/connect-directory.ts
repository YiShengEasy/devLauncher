export type Peer = {
  id: string; name: string; owner: boolean; online: boolean;
  lastSeen: number; favorite: boolean; expiresAt: number;
};
export type Directory = {
  canLink?: boolean; enabled: boolean; online: boolean; pending?: boolean; id?: string;
  desktopRequests?: { id: string; name: string; source: string; target: string; purpose: "pair" | "desktop"; code?: string; expiresAt: number }[];
  requests?: { id: string; name: string }[];
  hostId?: string; devices?: Peer[];
};

export function invitation(value: string | null) {
  return value && /^[A-Za-z0-9_-]{22}$/.test(value) ? value : "";
}

// Bookmarks are local and specific to a pairing and peer. Never interpret a
// directory label, pasted pairing link, fragment or credentials as a target.
export function targetOrigin(value: string, current: string) {
  const raw = value.trim();
  if (!/^https:\/\/[a-z0-9.\-\[\]:]+\/?$/i.test(raw)) return "";
  try {
    const { origin } = new URL(raw);
    return origin !== current && (raw.toLowerCase().replace(/\/$/, "").replace(/:443$/, "") === origin)
      ? origin : "";
  } catch { return ""; }
}
