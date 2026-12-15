import type { BuiltinManifest } from "../types";

export const manifest = {
  id: "operations",
  name: "项目工作台",
  description: "选择启动方案，运行项目任务，管理开发环境、服务和日志",
  keywords: ["运维桌面", "运维工具", "项目启动", "服务管理", "工作流", "端口", "Docker", "Podman", "SSH", "SFTP", "MySQL", "PostgreSQL", "RabbitMQ", "Workbench"],
  emoji: "DEV",
  window: { width: 1240, height: 800, resizable: true, transparent: true, decorations: false },
} as const satisfies BuiltinManifest;
