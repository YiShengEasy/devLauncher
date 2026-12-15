# 运维桌面 MCP 控制

## 需求

AI 可以先列出运维桌面项目，再按稳定项目 ID 查询状态、启动、停止或重启。工作流脚本、终端输出、项目绝对路径和凭据不出现在 MCP 响应中。未运行桌面应用时明确失败，不另起脚本或第二个应用进程。

## 接口

- `devlauncher_list_operations_projects`：返回 `revision` 以及项目的 ID、名称、分组、环境。
- `devlauncher_get_operations_status`：输入 `projectId`，返回运行记录 ID、状态、活动终端数和已配置端口的连通性。
- `devlauncher_start_operations_project`、`devlauncher_stop_operations_project`、`devlauncher_restart_operations_project`：输入 `projectId` 和来自列表的 `expectedRevision`。修订不符时拒绝操作。

这些工具与原有的 `devlauncher_list_projects`（任务发现项目）不同。控制请求通过 `devlauncherctl` 发往运行中的 Tauri 应用，并复用运维桌面原有的启动、停止和重启实现。启动和重启可能执行已保存的工作流，停止会终止关联的运行会话。

## 安全边界

应用只在 `127.0.0.1` 上监听临时端口；随机令牌放在应用数据目录的私有发现文件中。每次请求鉴权，限制请求大小与读取时间。不接受任意脚本、路径或外部地址。响应只输出必要状态；内部执行错误留在应用中查看。CLI 审计记录只含工具名、时间、风险类别、结果码及可获得的项目 ID。退出时清理本实例的发现文件，崩溃残留的文件无法连接到已停止的监听端口。

## 验证

- Rust 编译和现有单元测试。
- MCP 协议测试检查五个工具可发现，并在应用离线时拒绝连接。
- 安装版或开发版运行时，需手工验证列出项目、状态和三个控制动作，以及旧修订号拒绝操作。
