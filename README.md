# DevLauncher

DevLauncher 是一个常驻后台的桌面效率启动器。它用 Tauri 2 + React 构建，通过虚拟键盘和搜索打开应用、执行动作，配套截图、剪贴板、终端、远程桌面等内置工具。

## 当前定位

- 用虚拟键盘把高频动作固定到可记忆的位置。
- 用搜索和独立工具窗口处理临时查询、截图、剪贴板、终端等工作流。
- 在「设置 → 入口」中按需开启 Mac 灵动岛和桌面宠物。两个选项独立保存在本机，默认关闭。
- 桌面应用代码在 `app/`，官网/展示页代码在 `website/`，两者彼此独立。

## 主要功能

| 功能 | 说明 |
| --- | --- |
| 虚拟键盘 | 多页面按键绑定，支持应用、文件夹、文件、URL、SSH、脚本、系统命令和内置功能。在「设置 → 外观 → 键盘大小」选择预设或调整至 80%～130%，窗口会适配屏幕可用区域。 |
| 全局快捷键 | 呼出虚拟键盘、搜索、剪贴板和电子宠物；活动页面按键也可被快捷键触发。 |
| 搜索入口 | 搜索键盘绑定、内置功能和最近动作。打开搜索后按 `Option+1` 至 `Option+5` 分别查看最近文件、最近项目、最近失败、剪贴记录、常用命令。其他平台用 `Alt`。剪贴记录支持「仅收藏」。命令按回车复制，按 `Esc` 退出筛选。 |
| [令牌](docs/features/totp/README.md) | 查看和复制动态验证码。令牌名称和密钥随「设置 → 云同步」中的配置快照上传和恢复。 |
| Mac 灵动岛 | 鼠标移到灵动岛所在屏幕顶边的任意位置即可展开应用栏，悬停或点击剪贴板、文件库、最近和收藏可展开卡片。支持固定面板、复制剪贴内容、预览和拖出文件。点击项目状态或步骤进度直达运行记录，录屏时点击计时器可停止并保存。拖入文件可归档。 |
| 桌面宠物 | 支持自定义菜单和 Codex 状态。快捷键可以临时显示或隐藏桌宠，启动偏好保持不变。 |
| 截图工具 | 截图、区域选择、标注、复制、保存和发送到截图问题报告。 |
| 截图问题报告 | 汇总截图、编号说明、上下文和 AI Prompt。 |
| 剪贴板历史 | 复制或收藏文字、图片和文件。在历史和收藏中点「存入文件库」归档文件或图片。 |
| 内置终端 | PTY 终端窗口和命令执行辅助。 |
| 远程桌面 | RDP 配置管理、局域网屏幕查看和远控相关辅助能力。 |
| [手机远程访问](app/codex-remote/README.md) | 用手机浏览器访问 Mac 上的 Codex，单独授权后可查看 WorkBuddy 历史、后台续聊已有会话。 |
| 网页账号 | 在「设置 → 网页账号」管理绑定和查看 Chrome 自动填入配置说明，已有按键可直接打开此页。 |
| 快捷记忆 | 常用命令和快捷键速查，支持搜索、复制计数和排序。 |

## 默认快捷键

| 平台 | 快捷键 | 行为 |
| --- | --- | --- |
| macOS | 双击 `Ctrl` 或 `Option+J` | 呼出/隐藏虚拟键盘。 |
| macOS | `Option+K` | 打开搜索。 |
| macOS | `Option+V` | 打开剪贴板历史。 |
| macOS | `Option+P` | 呼出/隐藏桌面宠物。 |
| macOS | `Ctrl+字母或数字` | 在后台执行当前页对应的键位绑定。 |
| Windows/Linux | `Ctrl+Alt+J` | 呼出/隐藏虚拟键盘。 |
| Windows/Linux | `Ctrl+Alt+K` | 打开搜索。 |
| Windows/Linux | `Ctrl+Alt+V` | 打开剪贴板历史。 |
| Windows/Linux | `Ctrl+Alt+P` | 呼出/隐藏电子宠物。 |
| Windows/Linux | `Alt+<key>` | 触发当前页面对应按键绑定。 |

macOS 默认仅为当前页已绑定的键注册两键快捷键。绑定 C、D 等键会占用终端的 `Ctrl+C`、`Ctrl+D` 等组合。可在「设置 → 入口 → 虚拟键盘与搜索」关闭「使用 Ctrl 两键快捷键」，改用 `Cmd+Option+按键`。

虚拟键盘聚焦时还支持 `Tab` / `Shift+Tab` 切换页面。多数工具窗口支持 `Esc` 关闭或取消当前操作。

## 项目目录

更完整的目录说明见 [PROJECT_STRUCTURE.md](PROJECT_STRUCTURE.md)。

```text
devLauncher/
+-- app/                       # Tauri 桌面应用，包含 React 前端和 Rust 后端
+-- docs/                      # 仍需保留的设计、MCP 和执行记录文档
+-- mcp/                       # DevLauncher 电子宠物 MCP server
+-- plugins/                   # Codex 插件包
+-- scripts/                   # 仓库级辅助脚本
+-- website/                   # 独立官网/展示页
+-- AGENTS.md                  # Codex/Agent 仓库协作约定
+-- PROJECT_STRUCTURE.md       # 当前目录职责说明
+-- README.md                  # 项目总览
`-- package-lock.json          # 根目录历史锁文件，目前主要依赖在 app/ 和 website/
```

## 开发环境

建议版本：

- Node.js 18+
- Rust stable。当前依赖链要求 `rustc >= 1.88.0`。
- macOS 或 Windows，具备 Tauri 2 所需 WebView 环境。

安装桌面应用依赖：

```bash
cd app
npm install
```

运行桌面应用：

```bash
cd app
npm run tauri dev
```

构建前端：

```bash
cd app
npm run build
```

运行前端测试：

```bash
cd app
npm test
```

检查 Rust 后端：

```bash
cd app/src-tauri
cargo check
```

打包桌面应用：

```bash
cd app
npm run tauri build
```

## 桌面组件库

桌面端使用 Base UI。查看[控件规范与交互预览](docs/desktop-controls.md)了解按钮、输入框、下拉框、开关和字体的用法。

## 内置功能开发入口

新增或审计内置功能时通常需要检查这些位置：

```text
app/src/builtins/<id>/manifest.ts
app/src/builtins/<id>/App.tsx
app/src/builtins/_registry.ts
app/src/types/actions.ts
app/src/components/BuiltinIcon.tsx
app/src-tauri/tauri.conf.json
app/src-tauri/capabilities/default.json
app/src-tauri/src/builtins/<id>.rs
app/src-tauri/src/builtins/mod.rs
app/src-tauri/src/lib.rs
```

前端通过 `invoke(...)` 调用 Rust 命令；命令名通常和 `app/src-tauri/src/**.rs` 中的 `#[tauri::command]` 函数名一致。

## 官网

`website/` 是独立的官网/展示页项目，不参与桌面应用运行。

```bash
cd website
npm run dev
npm run build
```

## 电子宠物 MCP

仓库包含 DevLauncher 电子宠物 MCP server 和 Codex 插件：

```text
mcp/devlauncher-pet-mcp.mjs
plugins/devlauncher-pet/
scripts/pet-status.mjs
docs/devlauncher-pet-mcp.md
```

详细安装和使用方式见 [docs/devlauncher-pet-mcp.md](docs/devlauncher-pet-mcp.md)。

## 项目工作台与 Automation MCP

从虚拟键盘打开「项目工作台」，或用全局搜索定位项目、环境、端口和最近失败。选中项目后点「准备环境」，在服务行查看检查结果、端口占用和对应终端。在「项目任务」执行 npm 或 Runme 任务，「文件与配置」管理本地配置，「启动步骤」维护工作流及单步调试。使用「添加项目」可以导入本机方案或管理已有启动步骤。

失败时从运行历史复制诊断信息给 Codex。具备版本记录的本机方案支持按原条件复验。详见[工作台操作与验收记录](docs/features/project-workbench/09-refactor-acceptance.md)。

Codex 可通过本地 Automation MCP 预览、创建、更新和绑定工作流：

```text
app/src/components/WorkflowPanel.tsx
app/src-tauri/src/workflow.rs
app/src-tauri/src/bin/devlauncherctl.rs
mcp/devlauncher-automation-mcp.mjs
plugins/devlauncher-automation/
docs/features/workflow-automation/
```

完整需求、设计、实施计划、测试计划和实施报告见
[docs/features/workflow-automation/README.md](docs/features/workflow-automation/README.md)。

## 说明

仓库曾包含多个阶段性计划文档。当前文档入口集中在：

- [README.md](README.md)
- [PROJECT_STRUCTURE.md](PROJECT_STRUCTURE.md)
- [docs/devlauncher-pet-mcp.md](docs/devlauncher-pet-mcp.md)
- [docs/devlauncher-ui-final-spec.md](docs/devlauncher-ui-final-spec.md)
- [docs/features/README.md](docs/features/README.md)
- [docs/features/workflow-automation/README.md](docs/features/workflow-automation/README.md)
- [docs/features/project-workbench/README.md](docs/features/project-workbench/README.md)
- [website/README.md](website/README.md)
- [plugins/devlauncher-pet/README.md](plugins/devlauncher-pet/README.md)
- [plugins/devlauncher-automation/README.md](plugins/devlauncher-automation/README.md)
