import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from "react";
import { Languages, MonitorSmartphone, Moon, Sun } from "lucide-react";
import { resolveLocale, type Locale } from "../src/i18n";
import { MobilePicker } from "./MobilePicker";
import { locale, t } from "./locale";
import { useUploadBusy } from "./QuickUpload";

type Mode = "system" | "light" | "dark";
const themeKey = "devlauncher.mobile.appearance";
const languageKey = "devlauncher.locale";
const Appearance = createContext({ mode: "system" as Mode, dark: false, change: (_mode: Mode) => {} });

function read(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function Preferences({ children }: { children: ReactNode }) {
  const [mode, setMode] = useState<Mode>(() => {
    const saved = read(themeKey);
    return saved === "dark" || saved === "light" ? saved : "system";
  });
  const [systemDark, setSystemDark] = useState(() => matchMedia("(prefers-color-scheme: dark)").matches);
  const dark = mode === "system" ? systemDark : mode === "dark";
  useLayoutEffect(() => {
    const media = matchMedia("(prefers-color-scheme: dark)");
    const sync = () => setSystemDark(media.matches);
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#252932" : "#f6f6f6");
  }, [dark]);
  function change(next: Mode) {
    setMode(next);
    try { localStorage.setItem(themeKey, next); } catch { /* Session only */ }
  }
  return <Appearance.Provider value={{ mode, dark, change }}>{children}</Appearance.Provider>;
}

export const useAppearance = () => useContext(Appearance);
const modes = {
  system: { name: t("跟随系统", "System"), Icon: MonitorSmartphone },
  light: { name: t("雾银", "Silver"), Icon: Sun },
  dark: { name: t("石墨", "Graphite"), Icon: Moon },
};

export function DisplayChoices({ compact = false }: { compact?: boolean }) {
  const { mode, change } = useAppearance();
  const [language, setLanguage] = useState<Locale | "system">(() => {
    const saved = read(languageKey);
    return saved === "zh" || saved === "en" ? saved : "system";
  });
  const busy = useUploadBusy();
  const [error, setError] = useState(false);
  const Icon = modes[mode].Icon;
  function switchLanguage(next: Locale | "system") {
    try {
      if (next === "system") localStorage.removeItem(languageKey);
      else localStorage.setItem(languageKey, next);
      setLanguage(next);
      if (resolveLocale(next, navigator.language) !== locale) location.reload();
    } catch { setError(true); }
  }
  return <>
    <div className={compact ? "preferences compact" : "preferences group"}>
      <MobilePicker aria-label={t("语言", "Language")} icon={<Languages size={18} />} compact={compact}
        value={language} disabled={busy} onValueChange={next => switchLanguage(next as Locale | "system")}
        options={[
          { value: "system", label: t("跟随系统", "System") },
          { value: "zh", label: "简体中文" },
          { value: "en", label: "English" },
        ]} />
      <MobilePicker aria-label={t("外观", "Appearance")} icon={<Icon size={18} />} compact={compact}
        value={mode} disabled={false} onValueChange={next => change(next as Mode)}
        options={Object.entries(modes).map(([value, item]) => ({ value, label: item.name }))} />
    </div>
    {busy && <p>{t("上传结束后可切换语言。", "Language can be changed after the upload.")}</p>}
    {error && <p role="alert">{t("请允许浏览器保存语言偏好。", "Allow browser storage to save your language.")}</p>}
  </>;
}
