import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Select } from "@/components/ui/controls";
import { t } from "@/i18n";

type App = { name: string; path: string };

export function appOptions(apps: App[]) {
  const names = new Set<string>(), duplicates = new Set<string>();
  for (const { name } of apps) {
    if (names.has(name)) duplicates.add(name);
    names.add(name);
  }
  return apps.map(({ name, path }) => ({
    value: path, label: duplicates.has(name) ? name + " · " + path : name, title: path,
  })).sort((a, b) => a.label.localeCompare(b.label));
}

let lookup: Promise<App[]> | undefined;
function installed() {
  if (!lookup) {
    lookup = invoke<App[]>("list_installed_apps");
    lookup.then(() => window.setTimeout(() => { lookup = undefined; }, 30000),
      () => { lookup = undefined; });
  }
  return lookup;
}

export function InstalledApps({ target, select }: { target: string; select: (app: App) => void }) {
  const [apps, setApps] = useState<App[]>();
  useEffect(() => {
    let active = true;
    installed().then(items => { if (active) setApps(items ?? []); },
      () => { if (active) setApps([]); });
    return () => { active = false; };
  }, []);
  if (!apps?.length) return <div role="status" style={{ marginBottom: 10, color: "var(--dl-muted)" }}>
    {apps ? t("未找到应用，请浏览或输入路径。", "No apps found. Browse or enter a path.")
      : t("正在查找已安装的应用…", "Finding installed apps…")}
  </div>;
  return <Select searchable style={{ width: "100%", marginBottom: 12 }}
    aria-label={t("按名称选择应用", "Find an app by name")}
    value={apps.some(app => app.path === target) ? target : ""}
    options={[{ label: t("按名称搜索已安装的应用…", "Search installed apps by name…"), value: "", disabled: true }, ...appOptions(apps)]}
    onValueChange={path => {
      const app = apps.find(item => item.path === path);
      if (app) select(app);
    }}/>;
}
