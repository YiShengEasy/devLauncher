import messages from "./nativeMessages.json";
import { locale } from "./i18n";

const catalog: Readonly<Record<string, string>> = messages;
const templates = Object.entries(catalog)
  .filter(([key]) => key.includes("@"))
  .map(([key, value]) => ({ parts: key.split("@"), value }));

// Match only complete native messages. Keep interpolated paths, IDs and external
// diagnostics verbatim. Literal delimiters avoid regex backtracking on long logs.
export function nativeMessage(error: unknown, language = locale): string {
  const text = String(error);
  if (language !== "en" || !/[一-龥]/.test(text)) return text;
  if (Object.prototype.hasOwnProperty.call(catalog, text)) return catalog[text];
  for (const { parts, value } of templates) {
    if (!text.startsWith(parts[0]) || !text.endsWith(parts[parts.length - 1])) continue;
    let cursor = parts[0].length;
    const args: string[] = [];
    for (let i = 1; i < parts.length; i++) {
      const end = i === parts.length - 1 ? text.length - parts[i].length : text.indexOf(parts[i], cursor);
      if (end < cursor) break;
      args.push(text.slice(cursor, end));
      cursor = end + parts[i].length;
    }
    if (args.length === parts.length - 1) {
      let index = 0;
      return value.replace(/@/g, () => args[index++]);
    }
  }
  return text;
}
