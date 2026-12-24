export type Locale = "zh" | "en";
const key = "devlauncher.locale";

export function resolveLocale(saved: string | null, language: string): Locale {
  if (saved === "zh" || saved === "en") return saved;
  return /^zh(?:-|$)/i.test(language) ? "zh" : "en";
}

function initialLocale(): Locale {
  if (typeof window === "undefined") return "zh";
  let saved = null;
  try { saved = window.localStorage.getItem(key); } catch { /* unavailable in private views */ }
  return resolveLocale(saved, window.navigator.language);
}

export const locale = initialLocale();
export function t(zh: string, en: string): string {
  return locale === "en" ? en : zh;
}

export function setLocale(next: Locale) {
  localStorage.setItem(key, next);
  if (next !== locale) window.location.reload();
}

// Only passive surfaces may refresh automatically. Editors keep unsaved work.
export function syncPassiveLocale() {
  window.addEventListener("storage", event => {
    if (event.key === key && event.newValue !== locale) window.location.reload();
  });
}
