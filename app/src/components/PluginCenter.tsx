import { nativeMessage } from "@/nativeMessage";
import { t } from "../i18n";
import { Button, Input } from "@/components/ui/controls";
import { useEffect, useState } from "react";
import { emit } from "@tauri-apps/api/event";
import { open as dialogOpen } from "@tauri-apps/plugin-dialog";
import { useConfirmDialog } from "@/components/ConfirmDialog";
import { loadConfig, saveConfig } from "@/api/config";
import { createWorkflowsFromTemplatePackage } from "@/api/workflowTemplates";
import {
  fetchMarketplaceIndex,
  installPluginFromMarket,
  installPluginFromZip,
  listInstalledPlugins,
  setPluginEnabled,
  uninstallPlugin,
} from "@/plugins/api";
import { pluginIconSrc } from "@/plugins/registry";
import { ThemedIcon } from "@/icons/ThemedIcon";
import type { InstalledPlugin, MarketplacePluginEntry, MarketplaceWorkflowTemplatePackage } from "@/plugins/types";

const DEFAULT_MARKET_URL = "https://raw.githubusercontent.com/YiShengEasy/devLauncher/main/marketplace/marketplace.json";

const panelStyle: React.CSSProperties = {
  border: "1px solid var(--dl-border)",
  borderRadius: 10,
  padding: 12,
  background: "var(--dl-panel)",
};

function PluginIcon({ src, name }: { src?: string; name: string }) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (!src || failedSrc === src) {
    return (
      <div
        aria-hidden="true"
        style={{
          width: 34,
          height: 34,
          borderRadius: 8,
          display: "grid",
          placeItems: "center",
          flex: "0 0 auto",
          background: "var(--dl-control-bg)",
          color: "var(--dl-text)",
          fontSize: "var(--dl-font-size)",
          fontWeight: 800,
        }}
      >
        <ThemedIcon kind="plugin" size={23} classic={<>{name.charAt(0).toUpperCase()}</>} />
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={name}
      width={34}
      height={34}
      style={{
        flex: "0 0 auto",
        borderRadius: 8,
        objectFit: "cover",
        background: "var(--dl-control-bg)",
      }}
      onError={() => setFailedSrc(src)}
    />
  );
}

export function PluginCenter() {
  const [marketUrl, setMarketUrl] = useState(DEFAULT_MARKET_URL);
  const [plugins, setPlugins] = useState<InstalledPlugin[]>([]);
  const [market, setMarket] = useState<MarketplacePluginEntry[]>([]);
  const [templatePackages, setTemplatePackages] = useState<MarketplaceWorkflowTemplatePackage[]>([]);
  const [status, setStatus] = useState("");
  const { confirm: confirmAction, dialog: confirmDialog } = useConfirmDialog();

  async function refreshInstalled() {
    setPlugins(await listInstalledPlugins());
  }

  async function notifyPluginsChanged() {
    await emit("plugins-changed");
  }

  useEffect(() => {
    refreshInstalled().catch((error) => setStatus(nativeMessage(error)));
  }, []);

  async function loadMarket() {
    const url = marketUrl.trim();
    if (!url) {
      setStatus(t("请输入市场地址。", "Enter a marketplace URL."));
      return;
    }

    try {
      const index = await fetchMarketplaceIndex(url);
      setMarket(index.plugins);
      setTemplatePackages(index.workflowTemplatePackages ?? []);
      await refreshInstalled();
      await notifyPluginsChanged();
      setStatus(t("市场已刷新。", "Marketplace refreshed."));
    } catch (error) {
      setStatus(nativeMessage(error));
    }
  }

  async function installLocalZip() {
    const result = await dialogOpen({
      multiple: false,
      directory: false,
      filters: [{ name: "DevLauncher Plugin", extensions: ["zip"] }],
    });
    if (typeof result !== "string") return;

    try {
      await installPluginFromZip(result);
      await refreshInstalled();
      await notifyPluginsChanged();
      setStatus(t("插件已安装。", "Plugin installed."));
    } catch (error) {
      setStatus(nativeMessage(error));
    }
  }

  async function installMarket(entry: MarketplacePluginEntry) {
    try {
      await installPluginFromMarket(entry);
      await refreshInstalled();
      await notifyPluginsChanged();
      setStatus(t("插件已安装。", "Plugin installed."));
    } catch (error) {
      setStatus(nativeMessage(error));
    }
  }

  async function installTemplatePackage(pkg: MarketplaceWorkflowTemplatePackage) {
    try {
      const config = await loadConfig();
      const workflows = createWorkflowsFromTemplatePackage(pkg);
      await saveConfig(config, {
        ...config,
        schemaVersion: 2,
        revision: (config.revision ?? 0) + 1,
        workflows: [...(config.workflows ?? []), ...workflows],
      });
      setStatus(t(`已导入 ${workflows.length} 个工作流模板。`, `Imported ${workflows.length} workflow templates.`));
    } catch (error) {
      setStatus(nativeMessage(error));
    }
  }

  async function toggle(plugin: InstalledPlugin) {
    try {
      setPlugins(await setPluginEnabled(plugin.id, !plugin.enabled));
      await notifyPluginsChanged();
      setStatus(plugin.enabled ? t("插件已禁用。", "Plugin disabled.") : t("插件已启用。", "Plugin enabled."));
    } catch (error) {
      setStatus(nativeMessage(error));
    }
  }

  async function remove(plugin: InstalledPlugin) {
    const confirmed = await confirmAction({
      title: t("卸载插件", "Uninstall plugin"),
      message: t(`将卸载“${plugin.manifest.name}”。插件产生的外部数据可能不会一并删除。`, `Uninstall “${plugin.manifest.name}”? External data created by this plugin may remain.`),
      confirmLabel: t("卸载插件", "Uninstall plugin"),
    });
    if (!confirmed) return;
    try {
      setPlugins(await uninstallPlugin(plugin.id));
      await notifyPluginsChanged();
      setStatus(t("插件已卸载。", "Plugin uninstalled."));
    } catch (error) {
      setStatus(nativeMessage(error));
    }
  }

  return (
    <div style={{ display: "grid", gap: 14 }}>
      <section style={panelStyle}>
        <div style={{ fontSize: "var(--dl-font-size)", fontWeight: 800, marginBottom: 8 }}>{t("插件市场", "Plugin marketplace")}</div>
        <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) auto auto", gap: 8 }}>
          <Input aria-label={t("插件市场地址", "Marketplace URL")} className="w-full"
            value={marketUrl}
            onChange={(event) => setMarketUrl(event.target.value)}
            placeholder={DEFAULT_MARKET_URL}
          />
          <Button type="button" onClick={loadMarket}>{t("刷新", "Refresh")}</Button>
          <Button type="button" onClick={installLocalZip}>{t("本地安装", "Install locally")}</Button>
        </div>

        <div style={{ marginTop: 10 }}>
          {market.length === 0 ? (
            <div style={{ fontSize: "var(--dl-font-size-sm)", color: "var(--dl-muted)" }}>{t("暂无市场插件。", "No marketplace plugins.")}</div>
          ) : market.map((entry) => (
            <div
              key={`${entry.id}:${entry.version}`}
              style={{
                display: "flex",
                justifyContent: "space-between",
                gap: 12,
                padding: "10px 0",
                borderTop: "1px solid var(--dl-border)",
              }}
            >
              <div style={{ minWidth: 0, display: "flex", alignItems: "center", gap: 10 }}>
                <PluginIcon src={entry.icon} name={entry.name} />
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: "var(--dl-font-size)", fontWeight: 700 }}>{entry.name}</div>
                  <div style={{ fontSize: "var(--dl-caption)", color: "var(--dl-muted)", marginTop: 4 }}>
                    {entry.description ?? entry.id} / {entry.version}
                  </div>
                </div>
              </div>
              <Button variant="primary" type="button" onClick={() => installMarket(entry)}>{t("安装", "Install")}</Button>
            </div>
          ))}
        </div>
      </section>

      <section style={panelStyle}>
        <div style={{ fontSize: "var(--dl-font-size)", fontWeight: 800, marginBottom: 8 }}>{t("工作流模板包", "Workflow template packs")}</div>
        {templatePackages.length === 0 ? (
          <div style={{ fontSize: "var(--dl-font-size-sm)", color: "var(--dl-muted)" }}>{t("刷新市场后显示可导入的模板包。", "Refresh the marketplace to see available packs.")}</div>
        ) : templatePackages.map((pkg) => (
          <div
            key={`${pkg.id}:${pkg.version}`}
            style={{
              display: "flex",
              justifyContent: "space-between",
              gap: 12,
              padding: "10px 0",
              borderTop: "1px solid var(--dl-border)",
            }}
          >
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: "var(--dl-font-size)", fontWeight: 700 }}>{pkg.name}</div>
              <div style={{ fontSize: "var(--dl-caption)", color: "var(--dl-muted)", marginTop: 4 }}>
                {pkg.description ?? pkg.id} / {pkg.version} / {pkg.templates.length} {t("个模板", "templates")}
              </div>
            </div>
            <Button variant="primary" type="button" onClick={() => installTemplatePackage(pkg)}>{t("导入", "Import")}</Button>
          </div>
        ))}
      </section>

      <section style={panelStyle}>
        <div style={{ fontSize: "var(--dl-font-size)", fontWeight: 800, marginBottom: 8 }}>{t("已安装", "Installed")}</div>
        {plugins.length === 0 ? (
          <div style={{ fontSize: "var(--dl-font-size-sm)", color: "var(--dl-muted)" }}>{t("暂无插件。", "No plugins.")}</div>
        ) : plugins.map((plugin) => (
          <div
            key={plugin.id}
            style={{
              display: "flex",
              justifyContent: "space-between",
              gap: 12,
              padding: "10px 0",
              borderTop: "1px solid var(--dl-border)",
            }}
          >
            <div style={{ minWidth: 0, display: "flex", alignItems: "center", gap: 10 }}>
              <PluginIcon
                src={pluginIconSrc(plugin.iconPath ?? market.find((entry) => entry.id === plugin.id && entry.version === plugin.version)?.icon)}
                name={plugin.manifest.name}
              />
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: "var(--dl-font-size)", fontWeight: 700 }}>{plugin.manifest.name}</div>
                <div style={{ fontSize: "var(--dl-caption)", color: "var(--dl-muted)", marginTop: 4 }}>
                  {plugin.id} / {plugin.version} / {plugin.enabled ? t("已启用", "Enabled") : t("已禁用", "Disabled")}
                </div>
              </div>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <Button type="button" onClick={() => toggle(plugin)}>
                {plugin.enabled ? t("禁用", "Disable") : t("启用", "Enable")}
              </Button>
              <Button variant="danger" type="button" onClick={() => remove(plugin)}>{t("卸载", "Uninstall")}</Button>
            </div>
          </div>
        ))}
      </section>

      {status && (
        <div style={{ fontSize: "var(--dl-font-size-sm)", color: status.includes("已") ? "var(--dl-success)" : "var(--dl-danger)" }}>
          {status}
        </div>
      )}
      {confirmDialog}
    </div>
  );
}
