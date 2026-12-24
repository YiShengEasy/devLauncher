// No fallback to an unrelated phone pairing, including on reload or expiry.
const scoped = location.hash.startsWith("#route=") || location.search === "?office=1";
const parts = scoped && window.top === window && location.origin === window.devLauncherServer?.origin &&
  location.pathname === "/" && /^#route=([\w-]{22})\.([\w-]{43})\.([\w-]{22})\.(files|chat)$/.exec(location.hash);
export const office = scoped ? {
  id: parts ? parts[1] : "",
  target: parts ? parts[3] : "",
  purpose: parts ? parts[4] : "",
  expiresAt: 0,
} : undefined;
let code = parts ? parts[2] : "";
if (scoped) history.replaceState(null, "", "/?office=1");
export function officeUrl(path: string) {
  if (!office) return "/api/" + path;
  if (!office.id || Date.now() >= office.expiresAt) throw Error("Session expired");
  return "/s/" + office.id + "/api/" + path;
}

export async function openOffice() {
  if (!office || !code) throw Error();
  const body = JSON.stringify({id:office.id, code});
  code = "";
  const response = await fetch("/v2/handoff", {
    method:"POST", credentials:"same-origin", mode:"same-origin", cache:"no-store", redirect:"error",
    signal:AbortSignal.timeout(10000), headers:{"X-Codex-Remote":"1", "Content-Type":"application/json"}, body,
  });
  if (!response.ok) throw Error();
  const data = await response.json();
  const now = Date.now();
  if (data.base !== "/s/" + office.id || data.target !== office.target || data.purpose !== office.purpose ||
      !Number.isSafeInteger(data.expiresAt) || data.expiresAt <= now || data.expiresAt > now + 15 * 60_000) throw Error();
  office.expiresAt = data.expiresAt;
  return office.expiresAt;
}
