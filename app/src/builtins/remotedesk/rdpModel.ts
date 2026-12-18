import { t as trUi } from "../../i18n";
export type RdpClientKind = "auto" | "system" | "free_rdp";
export type RdpHostBackend = "free_rdp_shadow" | "gnome_remote_desktop";
export type RemoteTransport = "rdp" | "websocket_jpeg";

export interface RemoteDeskProfile {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  client_mode: RdpClientKind;
  has_password?: boolean;
}

export interface RdpCapabilities {
  platform: string;
  desktopSession: string;
  clients: RdpClientKind[];
  hostBackends: RdpHostBackend[];
  recommendedClient: RdpClientKind | null;
  recommendedHost: RdpHostBackend | null;
  hostErrorCode: string | null;
  executables: Record<string, string>;
}

export interface RdpLaunchResult {
  client: RdpClientKind;
  executable: string;
}

export interface RdpHostInfo {
  backend: RdpHostBackend;
  desktopSession: string;
  address: string;
  port: number;
  username: string;
  password: string;
  tls: boolean;
  nla: boolean;
}

export interface RdpHostStatus {
  running: boolean;
  backend: RdpHostBackend | null;
  desktopSession: string;
  address: string | null;
  port: number | null;
  tls: boolean;
  nla: boolean;
  errorCode: string | null;
  errorMessage: string | null;
}

type LegacyProfile = Omit<RemoteDeskProfile, "client_mode"> & {
  client_mode?: RdpClientKind;
};

export function normalizeProfile(profile: LegacyProfile): RemoteDeskProfile {
  return {
    ...profile,
    client_mode: profile.client_mode ?? "auto",
  };
}

export function clientLabel(client: RdpClientKind): string {
  switch (client) {
    case "system":
      return trUi("系统 RDP", "System RDP");
    case "free_rdp":
      return "FreeRDP";
    default:
      return trUi("自动选择", "Automatic");
  }
}

export function backendLabel(backend: RdpHostBackend | null): string {
  switch (backend) {
    case "free_rdp_shadow":
      return "FreeRDP Shadow";
    case "gnome_remote_desktop":
      return "GNOME Remote Desktop";
    default:
      return trUi("未检测到", "Not found");
  }
}

export function desktopLabel(session: string): string {
  switch (session) {
    case "windows_console":
      return trUi("Windows 当前桌面", "Windows desktop");
    case "x11":
      return trUi("Linux X11 当前桌面", "Linux X11 desktop");
    case "gnome_wayland":
      return trUi("GNOME Wayland 当前桌面", "GNOME Wayland desktop");
    case "macos_console":
      return trUi("macOS 当前桌面", "macOS desktop");
    case "other_wayland":
      return trUi("Wayland 当前桌面", "Wayland desktop");
    default:
      return trUi("未知桌面会话", "Unknown desktop session");
  }
}

export function hostAvailabilityMessage(code: string | null | undefined): string {
  switch (code) {
    case "unsupported_wayland":
      return trUi("当前 Wayland 桌面尚无可用的 RDP 当前桌面后端。", "No supported RDP backend for this Wayland desktop.");
    case "macos_host_phase_2":
      return trUi("macOS 暂不支持 RDP 主机。请在「共享本机」中开启浏览器远控。", "RDP hosting is unavailable on macOS. Use browser access under Share this computer.");
    case "host_backend_missing":
      return trUi("未找到 RDP 主机后端，请安装 FreeRDP Shadow 或启用 GNOME Remote Desktop。", "Install FreeRDP Shadow or enable GNOME Remote Desktop.");
    case "certificate_tool_missing":
      return trUi("缺少 winpr-makecert，无法生成 RDP TLS 证书。", "Install winpr-makecert to generate the RDP TLS certificate.");
    case "existing_rdp_service":
      return trUi("系统 RDP 服务已在运行，DevLauncher 不会覆盖现有配置。", "System RDP is running. Existing settings will be preserved.");
    case "port_in_use":
      return trUi("RDP 端口已被占用，请停止占用服务后重试。", "RDP port in use. Stop the conflicting service and retry.");
    case "permission_missing":
      return trUi("缺少屏幕控制权限，请完成系统授权后重试。", "Allow screen control in system settings and retry.");
    case "host_exited":
      return trUi("RDP 主机进程意外退出，请检查后端版本与日志。", "RDP host exited unexpectedly. Check the backend version and logs.");
    default:
      return "";
  }
}

export function transportLabel(transport: RemoteTransport): string {
  return transport === "rdp" ? "RDP" : trUi("浏览器远控", "Browser access");
}

export function visibleHostCredentials(
  status: RdpHostStatus,
  info: RdpHostInfo | null,
): Pick<RdpHostInfo, "username" | "password"> | null {
  if (!status.running || !info) return null;
  return { username: info.username, password: info.password };
}
