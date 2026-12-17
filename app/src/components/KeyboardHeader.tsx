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
        <span>双击 Ctrl 唤起</span>
      </div>
      <div className="keyboard-actions">
        <Button className="keyboard-workbench" title="打开项目工作台" aria-label="项目工作台"
          onClick={onWorkbench}>
          <ThemedIcon kind="operations" size={18} /><span>项目工作台</span>
        </Button>
        <Button title="搜索工具和动作" aria-label="搜索" onClick={onSearch}>
          <ThemedIcon kind="search" size={17} /><span>搜索</span>
        </Button>
        <Button title="设置" aria-label="设置" onClick={onSettings}>
          <ThemedIcon kind="system" size={18} classic={<SettingsIcon size={18} decorative />} />
        </Button>
        {showPin && <WindowPinButton density="regular" />}
        <span className="keyboard-divider"/>
        <MacWindowControls
          onClose={onClose}
          onMinimize={onMinimize}
          showPin={false}
          closeTitle="隐藏到托盘"
          minimizeTitle="最小化"
        />
      </div>
    </header>
  );
}
