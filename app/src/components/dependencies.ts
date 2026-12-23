import { t } from "../i18n";
import type { PermissionId } from "@/permissions/permissionHealth";

export interface EnvironmentCheck {
  id: string;
  state: "ready" | "missing" | "unknown" | "outdated";
  detail: string;
}
export interface Item {
  id: string;
  name: string;
  usage: string;
  permission?: PermissionId;
  url?: string;
  action?: string;
}

const nodeDownload = "https://nodejs.org/en/download";
export const permissions: Item[] = [
  { id: "screen", name: t("屏幕录制", "Screen Recording"), usage: t("截图、录屏和浏览器远程桌面", "Screenshots, recording and browser remote desktop"), permission: "screenRecording" },
  { id: "accessibility", name: t("辅助功能", "Accessibility"), usage: t("允许远程桌面操作本机键盘和鼠标", "Allow remote control of the local keyboard and mouse"), permission: "accessibility" },
  { id: "input", name: t("输入监控", "Input Monitoring"), usage: t("仅在双击 Control 无法唤起键盘时检查", "Check only if double-tapping Control fails to open the keyboard"), permission: "input" },
];
export const remote: Item[] = [
  { id: "node", name: "Node.js", usage: t("仅兼容模式需要 22.13 或以上版本，建议选择 macOS LTS 安装包", "Compatibility mode requires 22.13 or later. Choose the macOS LTS installer."), url: nodeDownload },
  { id: "codex", name: "Codex", usage: t("安装后先在 Mac 上登录。已有 CLI 可在高级设置中选择路径", "Sign in on your Mac after installation. Select an existing CLI in Advanced."), url: "https://openai.com/codex/" },
  { id: "workbuddy", name: "WorkBuddy", usage: t("可选。登录后创建会话，再为手机开启访问", "Optional. Sign in, start a chat and enable phone access."), url: "https://www.codebuddy.cn/app/" },
  { id: "npm", name: "npm", usage: t("仅 WorkBuddy 续聊首次安装 CodeBuddy CLI 时需要，随 Node.js 安装包提供", "Included with Node.js. Only needed to install CodeBuddy CLI for WorkBuddy replies."), url: nodeDownload },
];
export const development: Item[] = [
  { id: "docker", name: "Docker", usage: t("管理 Docker 容器，安装后需启动引擎", "Manage Docker containers. Start the engine after installing."), url: "https://docs.docker.com/desktop/setup/install/mac-install/" },
  { id: "podman", name: "Podman", usage: t("管理 Podman 容器，需配置可用连接", "Manage Podman containers. Requires a configured connection."), url: "https://podman.io/docs/installation", action: t("安装指南", "Setup guide") },
];
export const extra: Item[] = [
  { id: "chrome", name: "Google Chrome", usage: t("网页自动填入还需要扩展和本机通信组件，详见「网页账号」", "Autofill requires the extension and native messaging host. See Web accounts."), url: "https://www.google.com/chrome/" },
  { id: "translation", name: t("系统翻译", "System translation"), usage: t("截图翻译需要 macOS 15+ 和对应语言包", "Screenshot translation requires macOS 15+ and language packs"), url: "https://support.apple.com/zh-cn/108382", action: t("升级指南", "Upgrade guide") },
  { id: "ffmpeg", name: t("FFmpeg 和 FFprobe", "FFmpeg and FFprobe"), usage: t("视频抽帧、压缩、转 GIF 和提取音频时按需安装，普通录屏无需安装", "For video frames, compression, GIF and audio exports. Recording uses system tools."), url: "https://ffmpeg.org/download.html" },
  { id: "freerdp", name: "FreeRDP", usage: t("通过 RDP 连接其他电脑", "Connect to other computers via RDP"), url: "https://www.freerdp.com/", action: t("项目官网", "Project website") },
  { id: "ngrok", name: "ngrok", usage: t("浏览器远程桌面的可选公网隧道，需配置账号", "Optional public tunnel for browser remote desktop. Requires an account."), url: "https://ngrok.com/download/mac-os" },
];
