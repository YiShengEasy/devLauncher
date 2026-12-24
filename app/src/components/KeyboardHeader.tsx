import { t } from "../i18n";
import { Button } from "./ui/controls";
import { MacWindowControls } from "./MacWindowControls";
import { WindowPinButton } from "./WindowPinButton";
import { SettingsIcon } from "@/icons";
import { ThemedIcon } from "@/icons/ThemedIcon";

interface KeyboardHeaderProps {
  onWorkbench?: () => void;
  onSearch?: () => void;
  onSettings?: () => void;
  onClose: () => void;
  onMinimize: () => void;
  showPin?: boolean;
}

export function KeyboardHeader({ onWorkbench, onSearch, onSettings, onClose, onMinimize, showPin = true }: KeyboardHeaderProps) {
  return (
    <header className="keyboard-header" data-tauri-drag-region>
      <div className="keyboard-brand" data-tauri-drag-region>
        <img src="/devlauncher-icon.png" width={30} height={30} draggable={false} alt=""/>
        <strong>DevLauncher</strong>
        <span>{t("双击 Ctrl 唤起", "Double-tap Ctrl to open")}</span>
      </div>
      <div className="keyboard-actions">
        <Button className="keyboard-workbench" title={t("打开项目工作台", "Open project workspace")} aria-label={t("项目工作台", "Workspace")}
          onClick={onWorkbench}>
          <ThemedIcon kind="operations" size={18} /><span>{t("项目工作台", "Workspace")}</span>
        </Button>
        <Button title={t("搜索工具和动作", "Search tools and actions")} aria-label={t("搜索", "Search")} onClick={onSearch}>
          <ThemedIcon kind="search" size={17} /><span>{t("搜索", "Search")}</span>
        </Button>
        <Button title={t("设置", "Settings")} aria-label={t("设置", "Settings")} onClick={onSettings}>
          <ThemedIcon kind="system" size={18} classic={<SettingsIcon size={18} decorative />} />
        </Button>
        {showPin && <WindowPinButton density="regular" />}
        <span className="keyboard-divider"/>
        <MacWindowControls
          onClose={onClose}
          onMinimize={onMinimize}
          showPin={false}
          closeTitle={t("隐藏到托盘", "Hide to tray")}
          minimizeTitle={t("最小化", "Minimize")}
        />
      </div>
    </header>
  );
}
