// Tokenize a single command as text. No shell, substitutions, files or execution.
function words(text: string) {
  const output: string[] = [];
  let quote = "", token = "", started = false;
  for (let i = 0; i < text.length; ++i) {
    const c = text[i];
    if (c === "\\" && quote !== "'") {
      const next = text[++i];
      if (!next) return;
      if (next === "\n") continue;
      if (quote && !'\\"$`'.includes(next)) token += "\\";
      token += next;
    } else if (quote) {
      if (quote === c) quote = "";
      else token += c;
    } else if (c === "'" || c === '"') quote = c;
    else if (/[\n;&|<>`$()]/.test(c)) return;
    else if (/\s/.test(c)) {
      if (started) output.push(token);
      token = "";
      started = false;
      continue;
    } else token += c;
    started = true;
  }
  if (quote) return;
  if (started) output.push(token);
  return output;
}

export function curlDraft(text: string) {
  if (text.length > 65536 || text.includes("\0")) return;
  const tokens = words(text.trim().replace(/\r\n/g, "\n"));
  if (tokens?.[0]?.toLowerCase() !== "curl") return;
  let method = "", url = "", body: string | undefined;
  const headers = new Map<string, string>();
  for (let i = 1; i < tokens.length; i++) {
    const arg = tokens[i];
    if (["--compressed", "--silent", "--location", "-L", "-s", "-i", "--include"].includes(arg)) continue;
    if (arg === "-I" || arg === "--head") { method ||= "HEAD"; continue; }
    if (!arg.startsWith("-")) {
      if (url) return;
      url = arg;
      continue;
    }
    const joined = arg.match(/^(-[XHd])(.+)$/s) ?? arg.match(/^(--[a-z-]+)=(.*)$/s);
    const opt = joined?.[1] ?? arg;
    const value = joined?.[2] ?? tokens[++i];
    if (value === undefined) return;
    switch (opt) {
      case "--url":
        if (url) return;
        url = value;
        break;
      case "--request": case "-X":
        method = value.toUpperCase();
        if (!/^(GET|POST|PUT|DELETE|HEAD|PATCH|OPTIONS)$/.test(method)) return;
        break;
      case "--header": case "-H": {
        const header = value.match(/^(Accept|Content-Type):[ \t]*([^\r\n]+)$/i);
        if (header) headers.set(header[1].toLowerCase(), header[2]);
        break;
      }
      case "--user": case "-u": case "--cookie": case "-b": break;
      case "-d": case "--data": case "--data-raw": case "--data-binary": case "--json":
        if (body !== undefined || value.startsWith("@")) return;
        body = value;
        if (opt === "--json") {
          headers.set("content-type", "application/json");
          headers.set("accept", "application/json");
        } else if (!headers.has("content-type")) headers.set("content-type", "application/x-www-form-urlencoded");
        break;
      default: return;
    }
  }
  if (!/^https?:\/\//i.test(url) || /[\s\\]/.test(url)) return;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return; }
  if (parsed.username || parsed.password || !parsed.hostname) return;
  parsed.hash = "";
  method ||= body === undefined ? "GET" : "POST";
  if (body !== undefined && ["GET", "HEAD"].includes(method)) return;
  return {
    method, url: parsed.href,
    headers: Array.from(headers, ([key, value]) => ({ key, value, enabled: true })),
    body: body ?? "",
    bodyMode: body === undefined ? "none" : /json/i.test(headers.get("content-type") ?? "") ? "json" : "text",
  };
}
