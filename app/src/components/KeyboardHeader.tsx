import { Button } from "./ui/controls";
import { MacWindowControls } from "./MacWindowControls";
import { WindowPinButton } from "./WindowPinButton";
import { SettingsIcon, WorkbenchIcon } from "@/icons";
import { SearchIcon } from "@/icons/entryIcons";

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
        <Button className="keyboard-workbench" title="打开项目工作台"
          onClick={onWorkbench}>
          <WorkbenchIcon size={18} decorative />项目工作台
        </Button>
        <Button title="搜索工具和动作" onClick={onSearch}>
          <SearchIcon size={17} decorative />搜索
        </Button>
        <Button title="设置" aria-label="设置" onClick={onSettings}>
          <SettingsIcon size={18} decorative />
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
