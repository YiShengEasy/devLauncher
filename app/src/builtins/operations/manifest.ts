import { t as trUi } from "../../i18n";
import type { BuiltinManifest } from "../types";

export const manifest = {
  id: "operations",
  name: trUi("项目工作台", "Project Workbench"),
  description: trUi("选择启动方案，运行项目任务，管理开发环境、服务和日志", "Manage launch profiles, tasks, environments, services and logs"),
  keywords: ["运维桌面", "运维工具", "项目启动", "服务管理", "工作流", "端口", "Docker", "Podman", "SSH", "SFTP", "MySQL", "PostgreSQL", "RabbitMQ", "Workbench"],
  emoji: "DEV",
  window: { width: 1240, height: 800, resizable: true, transparent: true, decorations: false },
} as const satisfies BuiltinManifest;
