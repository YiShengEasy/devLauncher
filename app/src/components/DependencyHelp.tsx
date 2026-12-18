import { t } from "../i18n";
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ArrowUpRight } from "lucide-react";
import { isMacPlatform } from "@/platform/shortcuts";
import { Button } from "./ui/controls";
import { remote, development, extra, type EnvironmentCheck } from "./dependencies";

const sources = [...remote, ...development, ...extra];

export function DependencyHelp({ id }: { id: string }) {
  const [failed, setFailed] = useState(false);
  const item = sources.find(source => source.id === id);
  const url = item?.url;
  if (!isMacPlatform() || !item || !url) return null;
  return <span data-dependency={id}>
    <Button type="button" density="compact" variant="ghost" title={url}
      onClick={() => {
        setFailed(false);
        void openUrl(url).catch(() => setFailed(true));
      }}>
      {item.name} · {item.action ?? t("官网下载", "Download")}<ArrowUpRight size={12} />
    </Button>
    {failed && <span role="alert" style={{ userSelect: "text", overflowWrap: "anywhere" }}>{t("浏览器打开失败，请访问", "Could not open browser. Visit")} {url}</span>}
  </span>;
}

export function ChromeHelp() {
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    if (!isMacPlatform()) return;
    let active = true;
    void invoke<EnvironmentCheck[]>("check_environment", { scope: "chrome" })
      .then(rows => { if (active) setMissing(rows.some(row => row.id === "chrome" && row.state === "missing")); })
      .catch(() => {});
    return () => { active = false; };
  }, []);
  return missing ? <span> {t("未在常用位置找到 Chrome。", "Chrome not found in standard locations.")}<DependencyHelp id="chrome" /></span> : null;
}
