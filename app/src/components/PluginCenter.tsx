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
  border: "1px solid rgba(255,255,255,0.1)",
  borderRadius: 10,
  padding: 12,
  background: "rgba(255,255,255,0.035)",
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
          background: "rgba(255,255,255,0.08)",
          color: "rgba(255,255,255,0.74)",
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
        background: "rgba(255,255,255,0.08)",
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
    refreshInstalled().catch((error) => setStatus(String(error)));
  }, []);

  async function loadMarket() {
    const url = marketUrl.trim();
    if (!url) {
      setStatus("请输入市场地址。");
      return;
    }

    try {
      const index = await fetchMarketplaceIndex(url);
      setMarket(index.plugins);
      setTemplatePackages(index.workflowTemplatePackages ?? []);
      await refreshInstalled();
      await notifyPluginsChanged();
      setStatus("市场已刷新。");
    } catch (error) {
      setStatus(String(error));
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
      setStatus("插件已安装。");
    } catch (error) {
      setStatus(String(error));
    }
  }

  async function installMarket(entry: MarketplacePluginEntry) {
    try {
      await installPluginFromMarket(entry);
      await refreshInstalled();
      await notifyPluginsChanged();
      setStatus("插件已安装。");
    } catch (error) {
      setStatus(String(error));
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
      setStatus(`已导入 ${workflows.length} 个工作流模板。`);
    } catch (error) {
      setStatus(String(error));
    }
  }

  async function toggle(plugin: InstalledPlugin) {
    try {
      setPlugins(await setPluginEnabled(plugin.id, !plugin.enabled));
      await notifyPluginsChanged();
      setStatus(plugin.enabled ? "插件已禁用。" : "插件已启用。");
    } catch (error) {
      setStatus(String(error));
    }
  }

  async function remove(plugin: InstalledPlugin) {
    const confirmed = await confirmAction({
      title: "卸载插件",
      message: `将卸载“${plugin.manifest.name}”。插件产生的外部数据可能不会一并删除。`,
      confirmLabel: "卸载插件",
    });
    if (!confirmed) return;
    try {
      setPlugins(await uninstallPlugin(plugin.id));
      await notifyPluginsChanged();
      setStatus("插件已卸载。");
    } catch (error) {
      setStatus(String(error));
    }
  }

  return (
    <div style={{ display: "grid", gap: 14 }}>
      <section style={panelStyle}>
        <div style={{ fontSize: "var(--dl-font-size)", fontWeight: 800, marginBottom: 8 }}>插件市场</div>
        <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) auto auto", gap: 8 }}>
          <Input aria-label="插件市场地址" className="w-full"
            value={marketUrl}
            onChange={(event) => setMarketUrl(event.target.value)}
            placeholder={DEFAULT_MARKET_URL}
          />
          <Button type="button" onClick={loadMarket}>刷新</Button>
          <Button type="button" onClick={installLocalZip}>本地安装</Button>
        </div>

        <div style={{ marginTop: 10 }}>
          {market.length === 0 ? (
            <div style={{ fontSize: "var(--dl-font-size-sm)", color: "rgba(255,255,255,0.60)" }}>暂无市场插件。</div>
          ) : market.map((entry) => (
            <div
              key={`${entry.id}:${entry.version}`}
              style={{
                display: "flex",
                justifyContent: "space-between",
                gap: 12,
                padding: "10px 0",
                borderTop: "1px solid rgba(255,255,255,0.08)",
              }}
            >
              <div style={{ minWidth: 0, display: "flex", alignItems: "center", gap: 10 }}>
                <PluginIcon src={entry.icon} name={entry.name} />
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: "var(--dl-font-size)", fontWeight: 700 }}>{entry.name}</div>
                  <div style={{ fontSize: "var(--dl-caption)", color: "rgba(255,255,255,0.55)", marginTop: 4 }}>
                    {entry.description ?? entry.id} / {entry.version}
                  </div>
                </div>
              </div>
              <Button variant="primary" type="button" onClick={() => installMarket(entry)}>安装</Button>
            </div>
          ))}
        </div>
      </section>

      <section style={panelStyle}>
        <div style={{ fontSize: "var(--dl-font-size)", fontWeight: 800, marginBottom: 8 }}>工作流模板包</div>
        {templatePackages.length === 0 ? (
          <div style={{ fontSize: "var(--dl-font-size-sm)", color: "rgba(255,255,255,0.60)" }}>刷新市场后显示可导入的模板包。</div>
        ) : templatePackages.map((pkg) => (
          <div
            key={`${pkg.id}:${pkg.version}`}
            style={{
              display: "flex",
              justifyContent: "space-between",
              gap: 12,
              padding: "10px 0",
              borderTop: "1px solid rgba(255,255,255,0.08)",
            }}
          >
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: "var(--dl-font-size)", fontWeight: 700 }}>{pkg.name}</div>
              <div style={{ fontSize: "var(--dl-caption)", color: "rgba(255,255,255,0.55)", marginTop: 4 }}>
                {pkg.description ?? pkg.id} / {pkg.version} / {pkg.templates.length} 个模板
              </div>
            </div>
            <Button variant="primary" type="button" onClick={() => installTemplatePackage(pkg)}>导入</Button>
          </div>
        ))}
      </section>

      <section style={panelStyle}>
        <div style={{ fontSize: "var(--dl-font-size)", fontWeight: 800, marginBottom: 8 }}>已安装</div>
        {plugins.length === 0 ? (
          <div style={{ fontSize: "var(--dl-font-size-sm)", color: "rgba(255,255,255,0.60)" }}>暂无插件。</div>
        ) : plugins.map((plugin) => (
          <div
            key={plugin.id}
            style={{
              display: "flex",
              justifyContent: "space-between",
              gap: 12,
              padding: "10px 0",
              borderTop: "1px solid rgba(255,255,255,0.08)",
            }}
          >
            <div style={{ minWidth: 0, display: "flex", alignItems: "center", gap: 10 }}>
              <PluginIcon
                src={pluginIconSrc(plugin.iconPath ?? market.find((entry) => entry.id === plugin.id && entry.version === plugin.version)?.icon)}
                name={plugin.manifest.name}
              />
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: "var(--dl-font-size)", fontWeight: 700 }}>{plugin.manifest.name}</div>
                <div style={{ fontSize: "var(--dl-caption)", color: "rgba(255,255,255,0.55)", marginTop: 4 }}>
                  {plugin.id} / {plugin.version} / {plugin.enabled ? "已启用" : "已禁用"}
                </div>
              </div>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <Button type="button" onClick={() => toggle(plugin)}>
                {plugin.enabled ? "禁用" : "启用"}
              </Button>
              <Button variant="danger" type="button" onClick={() => remove(plugin)}>卸载</Button>
            </div>
          </div>
        ))}
      </section>

      {status && (
        <div style={{ fontSize: "var(--dl-font-size-sm)", color: status.includes("已") ? "rgba(74,222,128,0.86)" : "rgba(248,113,113,0.9)" }}>
          {status}
        </div>
      )}
      {confirmDialog}
    </div>
  );
}
