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
  { id: "screen", name: "屏幕录制", usage: "截图、录屏和浏览器远程桌面", permission: "screenRecording" },
  { id: "accessibility", name: "辅助功能", usage: "允许远程桌面操作本机键盘和鼠标", permission: "accessibility" },
  { id: "input", name: "输入监控", usage: "仅在双击 Control 无法唤起键盘时检查", permission: "input" },
];
export const remote: Item[] = [
  { id: "node", name: "Node.js", usage: "远程服务需要 22.13 或以上版本，建议选择 macOS LTS 安装包", url: nodeDownload },
  { id: "codex", name: "Codex", usage: "安装后先在 Mac 上登录。已有 CLI 可在高级设置中选择路径", url: "https://openai.com/codex/" },
  { id: "workbuddy", name: "WorkBuddy", usage: "可选。登录后创建会话，再为手机开启访问", url: "https://www.codebuddy.cn/app/" },
  { id: "npm", name: "npm", usage: "仅 WorkBuddy 续聊首次安装 CodeBuddy CLI 时需要，随 Node.js 安装包提供", url: nodeDownload },
];
export const development: Item[] = [
  { id: "python", name: "Python 3", usage: "运行本机启动方案需要 3.10+、启动清单和配套的 launch.py", url: "https://www.python.org/downloads/macos/" },
  { id: "runme", name: "Runme CLI", usage: "可选，用于发现更多 Markdown 任务", url: "https://docs.runme.dev/installation/cli/", action: "安装指南" },
  { id: "docker", name: "Docker", usage: "管理 Docker 容器，安装后需启动引擎", url: "https://docs.docker.com/desktop/setup/install/mac-install/" },
  { id: "podman", name: "Podman", usage: "管理 Podman 容器，需配置可用连接", url: "https://podman.io/docs/installation", action: "安装指南" },
];
export const extra: Item[] = [
  { id: "chrome", name: "Google Chrome", usage: "网页自动填入还需要扩展和本机通信组件，详见「网页账号」", url: "https://www.google.com/chrome/" },
  { id: "translation", name: "系统翻译", usage: "截图翻译需要 macOS 15+ 和对应语言包", url: "https://support.apple.com/zh-cn/108382", action: "升级指南" },
  { id: "ffmpeg", name: "FFmpeg 和 FFprobe", usage: "视频抽帧插件需要，普通录屏可直接使用系统能力", url: "https://ffmpeg.org/download.html" },
  { id: "freerdp", name: "FreeRDP", usage: "通过 RDP 连接其他电脑", url: "https://www.freerdp.com/", action: "项目官网" },
  { id: "ngrok", name: "ngrok", usage: "浏览器远程桌面的可选公网隧道，需配置账号", url: "https://ngrok.com/download/mac-os" },
];

export const openssl = { id: "openssl", name: "OpenSSL 3", usage: "生成局域网证书", url: "https://formulae.brew.sh/formula/openssl@3", action: "安装指南" };
