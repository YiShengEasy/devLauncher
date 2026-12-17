# 技术设计

状态：初始设计，具体接口在实施阶段依据现有代码细化。

## 统一对象

```text
Host -> Project -> Service -> ResourceConnection
           |
           +-> WorkflowBinding -> WorkflowRun -> TerminalSession
```

- Host：本机或远程主机，描述执行与检查位置。
- Project：名称、图标、分组、环境、工作目录与关联工作流。
- Service：启动实例、托管会话、访问入口与健康检查。
- ResourceConnection：数据库、队列、容器或文件连接，通过凭据引用连接。
- WorkflowBinding：启动、停止、发布、检查等角色关联已有工作流 ID。

## 生命周期

工作流执行状态与服务状态分离。工作流成功仅说明步骤完成。服务健康根据托管进程与配置的检查独立计算，至少包含未知、启动中、健康、异常、停止中、已停止。

端口可连接不等同于该端口属于本次运行；保存启动实例与会话归属，健康检查作为辅助证据。重启需等待旧实例停止；无法确认停止时提供错误，不直接重复启动。

## 接入现有系统

- 配置读取：`app/src/api/config.ts`。
- 工作流命令：`app/src/api/workflow.ts`。
- 工作流执行与运行记录：`app/src-tauri/src/workflow.rs`。
- PTY 会话及输出：`app/src-tauri/src/builtins/terminal.rs`。
- 工作流独立窗口：`app/src/entry/WorkflowWindowApp.tsx`。
- 项目发现入口：`app/src/builtins/projecttasks/App.tsx`。

新页面通过现有 API 执行工作流。服务管理能力落在 Rust 后端，防止关闭或切换页面后失去会话归属。新增配置应具备版本、默认值、校验和并发更新保护，不能因旧窗口保存而丢失字段。

## 日志与工具

日志携带主机、项目、服务、运行实例和会话标识。各会话保持独立字节偏移与文本解码；聚合视图避免多个 ANSI 控制流相互清屏或覆盖。单会话保留完整终端交互。

文件、数据库、队列和容器采用各自适配器，共享连接、错误和操作记录模型。先完成明确产品场景，再扩展通用能力；不把任意脚本输出伪装成可靠状态。
