import { t as trUi } from "../../i18n";
export interface HostStatus {
  running: boolean;
  connections: number;
  pin: string | null;
  token: string | null;
  local_ip: string;
  addresses: string[];
  port: number;
  error: string | null;
}

// The browser page is always at the root. Never let pasted credentials become
// part of a request path, query, username, or an external app's custom scheme.
export function viewerUrl(value: string): URL | null {
  const match = /^(?:(https?|wss?):\/\/)?([a-z0-9.-]+|\[[a-f0-9:.]+\])(?::(\d{1,5}))?\/?(#[a-z0-9_-]{32})?$/i.exec(value.trim());
  if (!match) return null;
  const [, protocol, host, port, hash = ""] = match;
  const scheme = /^(https|wss)$/i.test(protocol) ? "https" : "http";
  if (!protocol && !port) return null;
  if (port && Number(port) === 0) return null;
  try {
    return new URL(`${scheme}://${host}${port ? ":" + port : ""}/${hash}`);
  } catch {
    return null;
  }
}

export function shareAddresses(host: HostStatus, ngrok: string | null) {
  const choices: { value: string; label: string }[] = [];
  const tunnel = ngrok && viewerUrl(ngrok);
  if (tunnel && ngrok.startsWith("https://") && !tunnel.hash) {
    choices.push({ value: tunnel.origin, label: trUi("公网 · ngrok HTTPS", "Public · ngrok HTTPS") });
  }
  for (const ip of new Set([host.local_ip, ...host.addresses])) {
    if (!ip || ip.startsWith("127.") || ip === "::1" || ip === "0.0.0.0") continue;
    const address = ip.includes(":") ? `[${ip}]` : ip;
    const url = viewerUrl(`${address}:${host.port}`);
    if (url) choices.push({ value: url.origin, label: trUi("局域网 · ", "LAN · ") + ip });
  }
  return choices;
}
