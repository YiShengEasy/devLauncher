import { t as trUi } from "../../i18n";
import type {
  CategoryId,
  CustomMemoryCategory,
  CustomMemoryItem,
  MemoryCategory,
  MemoryKind,
  MemoryItem,
  MergedQuickMemoryData,
  OrderState,
  QuickMemoryData,
} from "./model";

export interface CategoryDraft {
  name: string;
  subtitle: string;
  accent: string;
}

export interface ItemDraft {
  title: string;
  value: string;
  detail: string;
  kind: MemoryKind;
  tagsText: string;
}

export const BUILTIN_CATEGORIES: MemoryCategory[] = [
  { id: "linux", name: "Linux / Shell", subtitle: trUi("文件、进程、网络、排障", "Files, processes, networking, diagnostics"), accent: "#5eead4", source: "builtin" },
  { id: "git", name: "Git", subtitle: trUi("分支、提交、回滚、协作", "Branches, commits, recovery, collaboration"), accent: "#f97316", source: "builtin" },
  { id: "vscode", name: "VS Code", subtitle: trUi("导航、编辑、重构、终端", "Navigation, editing, refactoring, terminal"), accent: "#38bdf8", source: "builtin" },
  { id: "docker", name: "Docker", subtitle: trUi("容器、镜像、日志、清理", "Containers, images, logs, cleanup"), accent: "#60a5fa", source: "builtin" },
  { id: "node", name: "Node / Package", subtitle: trUi("npm、pnpm、调试、依赖", "npm, pnpm, debugging, dependencies"), accent: "#a3e635", source: "builtin" },
];

export const BUILTIN_MEMORY_ITEMS: MemoryItem[] = [
  {
    id: "linux-ls",
    category: "linux",
    title: trUi("查看目录详情", "List directory details"),
    value: "ls -lah",
    detail: trUi("显示隐藏文件、权限、大小和修改时间，排查路径内容最常用。", "Show hidden files, permissions, size and modification times."),
    kind: "command",
    tags: ["file", "inspect"],
    priority: true,
    source: "builtin",
  },
  {
    id: "linux-find-name",
    category: "linux",
    title: trUi("按文件名搜索", "Find files by name"),
    value: "find . -name \"*.log\" -type f",
    detail: trUi("从当前目录递归查找指定模式文件，适合没有 rg/fd 的环境。", "Find files matching a pattern recursively, even without rg or fd."),
    kind: "command",
    tags: ["file", "search"],
    source: "builtin",
  },
  {
    id: "linux-grep",
    category: "linux",
    title: trUi("文本检索", "Search text"),
    value: "grep -R \"TODO\" .",
    detail: trUi("递归搜索文本；大仓库优先用 rg，这条用于基础环境兜底。", "Search this directory and its subdirectories for TODO."),
    kind: "command",
    tags: ["search", "text"],
    source: "builtin",
  },
  {
    id: "linux-ps",
    category: "linux",
    title: trUi("查进程", "Find a process"),
    value: "ps aux | grep node",
    detail: trUi("确认服务是否仍在运行，定位 PID 后可结合 kill 使用。", "Filter running processes by name."),
    kind: "command",
    tags: ["process"],
    priority: true,
    source: "builtin",
  },
  {
    id: "linux-ports",
    category: "linux",
    title: trUi("查看端口占用", "Check a port"),
    value: "lsof -i :3000",
    detail: trUi("确认本地端口被哪个进程占用，开发服务器冲突时高频使用。", "Identify the process using port 3000."),
    kind: "command",
    tags: ["network", "process"],
    source: "builtin",
  },
  {
    id: "linux-tail",
    category: "linux",
    title: trUi("实时看日志", "Follow logs"),
    value: "tail -f app.log",
    detail: trUi("跟随日志输出，适合观察请求、错误和后台任务。", "Stream new lines from the log file."),
    kind: "command",
    tags: ["log"],
    source: "builtin",
  },
  {
    id: "git-status",
    category: "git",
    title: trUi("查看工作区状态", "Working tree status"),
    value: "git status --short",
    detail: trUi("用紧凑格式确认修改、暂存和未跟踪文件。", "List changed and untracked files in brief."),
    kind: "command",
    tags: ["status"],
    priority: true,
    source: "builtin",
  },
  {
    id: "git-diff",
    category: "git",
    title: trUi("查看未暂存改动", "Unstaged changes"),
    value: "git diff",
    detail: trUi("提交前检查实际代码差异，避免把临时调试改动带进去。", "Compare working files against the index."),
    kind: "command",
    tags: ["review"],
    source: "builtin",
  },
  {
    id: "git-log",
    category: "git",
    title: trUi("查看提交线", "Commit graph"),
    value: "git log --oneline --graph --decorate -n 20",
    detail: trUi("快速理解分支历史和最近提交关系。", "Show the latest 20 commits and branch labels."),
    kind: "command",
    tags: ["history"],
    source: "builtin",
  },
  {
    id: "git-switch",
    category: "git",
    title: trUi("创建并切换分支", "Create and switch branches"),
    value: "git switch -c feature/name",
    detail: trUi("从当前 HEAD 创建新分支并进入工作。", "Start a branch from the current commit."),
    kind: "command",
    tags: ["branch"],
    source: "builtin",
  },
  {
    id: "git-restore",
    category: "git",
    title: trUi("撤销单个文件改动", "Discard file edits"),
    value: "git restore path/to/file",
    detail: trUi("只回退指定文件的未暂存改动，使用前先确认 diff。", "Restore a file from the index. Unsaved changes to the file will be lost."),
    kind: "command",
    tags: ["restore"],
    source: "builtin",
  },
  {
    id: "git-stash",
    category: "git",
    title: trUi("临时保存现场", "Stash work"),
    value: "git stash push -m \"wip\"",
    detail: trUi("切分支或拉取前临时收起未完成改动。", "Set tracked changes aside with a short description."),
    kind: "command",
    tags: ["wip"],
    source: "builtin",
  },
  {
    id: "vscode-command-palette",
    category: "vscode",
    title: trUi("命令面板", "Command palette"),
    value: "Ctrl+Shift+P",
    detail: trUi("执行所有 VS Code 命令，找不到入口时先用它。", "Find and run editor actions by name."),
    kind: "shortcut",
    tags: ["navigate"],
    priority: true,
    source: "builtin",
  },
  {
    id: "vscode-file",
    category: "vscode",
    title: trUi("快速打开文件", "Quick open"),
    value: "Ctrl+P",
    detail: trUi("按文件名跳转，是大项目里最高频的导航快捷键。", "Find files by name without browsing folders."),
    kind: "shortcut",
    tags: ["navigate"],
    priority: true,
    source: "builtin",
  },
  {
    id: "vscode-symbol",
    category: "vscode",
    title: trUi("文件内符号跳转", "Go to symbol"),
    value: "Ctrl+Shift+O",
    detail: trUi("在当前文件内跳转函数、类、常量。", "Jump to a symbol in this file."),
    kind: "shortcut",
    tags: ["navigate"],
    source: "builtin",
  },
  {
    id: "vscode-terminal",
    category: "vscode",
    title: trUi("切换终端", "Toggle terminal"),
    value: "Ctrl+`",
    detail: trUi("打开或隐藏集成终端，适合边改边跑命令。", "Show or hide the integrated terminal."),
    kind: "shortcut",
    tags: ["terminal"],
    source: "builtin",
  },
  {
    id: "vscode-rename",
    category: "vscode",
    title: trUi("重命名符号", "Rename symbol"),
    value: "F2",
    detail: trUi("基于语言服务安全重命名变量、函数和类型。", "Update a symbol and its references."),
    kind: "shortcut",
    tags: ["refactor"],
    source: "builtin",
  },
  {
    id: "vscode-multi-cursor",
    category: "vscode",
    title: trUi("选择下一个匹配项", "Select next match"),
    value: "Ctrl+D",
    detail: trUi("逐个选择相同文本，多光标编辑小范围重复内容。", "Add the next occurrence to the current selection."),
    kind: "shortcut",
    tags: ["edit"],
    source: "builtin",
  },
  {
    id: "docker-ps",
    category: "docker",
    title: trUi("查看运行容器", "Running containers"),
    value: "docker ps",
    detail: trUi("确认容器、端口映射、状态和名称。", "List active containers and mapped ports."),
    kind: "command",
    tags: ["container"],
    priority: true,
    source: "builtin",
  },
  {
    id: "docker-logs",
    category: "docker",
    title: trUi("跟随容器日志", "Follow container logs"),
    value: "docker logs -f container_name",
    detail: trUi("排查服务启动失败、请求错误和后台任务。", "Watch new output from a named container."),
    kind: "command",
    tags: ["log"],
    source: "builtin",
  },
  {
    id: "docker-exec",
    category: "docker",
    title: trUi("进入容器 Shell", "Open container shell"),
    value: "docker exec -it container_name sh",
    detail: trUi("进入容器内部检查文件、环境变量和网络。", "Start an interactive shell in a running container."),
    kind: "command",
    tags: ["debug"],
    source: "builtin",
  },
  {
    id: "docker-compose",
    category: "docker",
    title: trUi("启动 Compose 服务", "Start Compose services"),
    value: "docker compose up -d",
    detail: trUi("后台启动 compose.yml 中定义的开发依赖。", "Start the services in the background."),
    kind: "command",
    tags: ["compose"],
    priority: true,
    source: "builtin",
  },
  {
    id: "docker-prune",
    category: "docker",
    title: trUi("清理未使用资源", "Clean unused resources"),
    value: "docker system prune",
    detail: trUi("释放磁盘前先确认不会删除仍需要的缓存和停止容器。", "Review the prompt before removing stopped containers, unused networks, dangling images and build cache."),
    kind: "command",
    tags: ["clean"],
    source: "builtin",
  },
  {
    id: "node-install",
    category: "node",
    title: trUi("安装依赖", "Install dependencies"),
    value: "npm install",
    detail: trUi("根据 package.json / lockfile 安装当前项目依赖。", "Install the dependencies in package.json."),
    kind: "command",
    tags: ["deps"],
    priority: true,
    source: "builtin",
  },
  {
    id: "node-run",
    category: "node",
    title: trUi("查看可运行脚本", "List scripts"),
    value: "npm run",
    detail: trUi("列出 package.json scripts，接手项目时先看这里。", "See available package scripts."),
    kind: "command",
    tags: ["scripts"],
    source: "builtin",
  },
  {
    id: "node-dev",
    category: "node",
    title: trUi("启动开发服务", "Start dev server"),
    value: "npm run dev",
    detail: trUi("大多数 Vite/Next/前端项目的本地开发入口。", "Run the dev script for this package."),
    kind: "command",
    tags: ["dev"],
    priority: true,
    source: "builtin",
  },
  {
    id: "node-outdated",
    category: "node",
    title: trUi("检查过期依赖", "Outdated packages"),
    value: "npm outdated",
    detail: trUi("查看 current、wanted、latest 三列，判断升级范围。", "Compare installed, wanted and latest versions."),
    kind: "command",
    tags: ["deps"],
    source: "builtin",
  },
  {
    id: "node-why",
    category: "node",
    title: trUi("定位依赖来源", "Explain dependency"),
    value: "npm explain package-name",
    detail: trUi("查某个包为什么会出现在依赖树中。", "Find which dependencies require this package."),
    kind: "command",
    tags: ["deps", "debug"],
    source: "builtin",
  },
  {
    id: "linux-pwd",
    category: "linux",
    title: trUi("显示当前目录", "Current directory"),
    value: "pwd",
    detail: trUi("确认自己现在在哪个路径，执行删除、移动、构建命令前先看一眼。", "Show the absolute working directory."),
    kind: "command",
    tags: ["path", "beginner"],
    priority: true,
    source: "builtin",
  },
  {
    id: "linux-cd-home",
    category: "linux",
    title: trUi("回到用户目录", "Go home"),
    value: "cd ~",
    detail: trUi("快速回到当前用户的 home 目录，适合从很深的路径退出来。", "Switch to your home directory."),
    kind: "command",
    tags: ["path", "beginner"],
    source: "builtin",
  },
  {
    id: "linux-mkdir",
    category: "linux",
    title: trUi("创建多级目录", "Create nested folders"),
    value: "mkdir -p logs/app",
    detail: trUi("-p 会自动创建不存在的上级目录，目录已存在也不会报错。", "Create missing parent directories too."),
    kind: "command",
    tags: ["file", "directory"],
    source: "builtin",
  },
  {
    id: "linux-cp-dir",
    category: "linux",
    title: trUi("复制目录", "Copy folder"),
    value: "cp -r source_dir target_dir",
    detail: trUi("递归复制目录及其内容，复制前确认目标路径。", "Copy a directory and its contents recursively."),
    kind: "command",
    tags: ["file", "copy"],
    source: "builtin",
  },
  {
    id: "linux-mv",
    category: "linux",
    title: trUi("移动或重命名", "Move or rename"),
    value: "mv old_name new_name",
    detail: trUi("同目录下是重命名，不同目录下是移动。", "Move an item or change its name."),
    kind: "command",
    tags: ["file", "rename"],
    source: "builtin",
  },
  {
    id: "linux-rm-safe",
    category: "linux",
    title: trUi("删除文件", "Delete file"),
    value: "rm file.txt",
    detail: trUi("删除不可恢复，递归删除目录前先用 ls 确认路径。", "Remove the file directly. Check the path first."),
    kind: "command",
    tags: ["file", "delete"],
    source: "builtin",
  },
  {
    id: "linux-du",
    category: "linux",
    title: trUi("查看目录大小", "Directory sizes"),
    value: "du -sh *",
    detail: trUi("查看当前目录下各项占用，排查磁盘空间最常用。", "Summarize disk usage for visible items."),
    kind: "command",
    tags: ["disk"],
    source: "builtin",
  },
  {
    id: "linux-df",
    category: "linux",
    title: trUi("查看磁盘空间", "Free disk space"),
    value: "df -h",
    detail: trUi("显示各分区剩余空间，服务器构建失败时常用。", "Show capacity and available space on mounted disks."),
    kind: "command",
    tags: ["disk"],
    source: "builtin",
  },
  {
    id: "linux-chmod",
    category: "linux",
    title: trUi("增加执行权限", "Make executable"),
    value: "chmod +x script.sh",
    detail: trUi("脚本提示 permission denied 时，常需要先加执行权限。", "Allow the script to run directly."),
    kind: "command",
    tags: ["permission"],
    source: "builtin",
  },
  {
    id: "linux-curl-head",
    category: "linux",
    title: trUi("检查 URL 响应头", "Inspect URL headers"),
    value: "curl -I https://example.com",
    detail: trUi("快速看 HTTP 状态码、重定向和缓存头。", "Request headers without the body."),
    kind: "command",
    tags: ["network", "http"],
    source: "builtin",
  },
  {
    id: "linux-tar",
    category: "linux",
    title: trUi("解压 tar.gz", "Extract tar.gz"),
    value: "tar -xzvf archive.tar.gz",
    detail: trUi("解压常见 Linux 压缩包，x 解包、z gzip、v 显示过程、f 指定文件。", "Unpack a gzip archive and list extracted files."),
    kind: "command",
    tags: ["archive"],
    source: "builtin",
  },
  {
    id: "git-add-patch",
    category: "git",
    title: trUi("交互式暂存部分改动", "Stage selected changes"),
    value: "git add -p",
    detail: trUi("把同一文件里的改动拆开暂存，适合提交保持干净。", "Review individual changes before staging."),
    kind: "command",
    tags: ["stage", "review"],
    source: "builtin",
  },
  {
    id: "git-commit",
    category: "git",
    title: trUi("提交改动", "Commit changes"),
    value: "git commit -m \"message\"",
    detail: trUi("把已暂存内容生成提交；message 写清楚为什么改。", "Record staged changes with a message."),
    kind: "command",
    tags: ["commit"],
    priority: true,
    source: "builtin",
  },
  {
    id: "git-pull-rebase",
    category: "git",
    title: trUi("拉取并变基", "Pull and rebase"),
    value: "git pull --rebase",
    detail: trUi("更新当前分支并尽量保持提交历史线性。", "Replay local commits on top of upstream changes."),
    kind: "command",
    tags: ["sync"],
    source: "builtin",
  },
  {
    id: "git-fetch",
    category: "git",
    title: trUi("获取远端更新", "Fetch remotes"),
    value: "git fetch --all --prune",
    detail: trUi("同步远端分支信息并清理已删除的远端引用。", "Update all remotes and prune stale tracking branches."),
    kind: "command",
    tags: ["sync", "remote"],
    source: "builtin",
  },
  {
    id: "git-branch",
    category: "git",
    title: trUi("查看分支", "List branches"),
    value: "git branch -vv",
    detail: trUi("查看本地分支、上游分支和领先/落后状态。", "Show local branches, upstreams and latest commits."),
    kind: "command",
    tags: ["branch"],
    source: "builtin",
  },
  {
    id: "git-show",
    category: "git",
    title: trUi("查看某次提交", "Inspect a commit"),
    value: "git show --stat HEAD",
    detail: trUi("快速看最近提交改了哪些文件和摘要。", "Show the commit message and file statistics."),
    kind: "command",
    tags: ["history"],
    source: "builtin",
  },
  {
    id: "git-blame",
    category: "git",
    title: trUi("查看每行来源", "Trace line history"),
    value: "git blame path/to/file",
    detail: trUi("定位某行是谁在什么时候改的，用于理解历史背景。", "Identify the commit that last changed each line."),
    kind: "command",
    tags: ["history", "debug"],
    source: "builtin",
  },
  {
    id: "git-cherry-pick",
    category: "git",
    title: trUi("摘取提交", "Cherry-pick commit"),
    value: "git cherry-pick <commit>",
    detail: trUi("把另一个分支上的某个提交应用到当前分支。", "Apply a specific commit to the current branch."),
    kind: "command",
    tags: ["branch"],
    source: "builtin",
  },
  {
    id: "vscode-go-definition",
    category: "vscode",
    title: trUi("跳转到定义", "Go to definition"),
    value: "F12",
    detail: trUi("跳到函数、类型、变量的定义位置。", "Open the definition of the selected symbol."),
    kind: "shortcut",
    tags: ["navigate"],
    priority: true,
    source: "builtin",
  },
  {
    id: "vscode-peek-definition",
    category: "vscode",
    title: trUi("预览定义", "Peek definition"),
    value: "Alt+F12",
    detail: trUi("在当前文件内弹出定义预览，不打断上下文。", "View the definition inline."),
    kind: "shortcut",
    tags: ["navigate"],
    source: "builtin",
  },
  {
    id: "vscode-find-file",
    category: "vscode",
    title: trUi("文件内搜索", "Find in file"),
    value: "Ctrl+F",
    detail: trUi("在当前文件查找文本。", "Search the current editor."),
    kind: "shortcut",
    tags: ["search"],
    source: "builtin",
  },
  {
    id: "vscode-find-workspace",
    category: "vscode",
    title: trUi("全局搜索", "Search workspace"),
    value: "Ctrl+Shift+F",
    detail: trUi("在整个工作区搜索文本，理解代码调用关系时高频使用。", "Find text across files."),
    kind: "shortcut",
    tags: ["search"],
    priority: true,
    source: "builtin",
  },
  {
    id: "vscode-format",
    category: "vscode",
    title: trUi("格式化当前文件", "Format document"),
    value: "Shift+Alt+F",
    detail: trUi("用配置好的 formatter 格式化当前文件。", "Format the active file with the configured formatter."),
    kind: "shortcut",
    tags: ["format"],
    source: "builtin",
  },
  {
    id: "vscode-comment",
    category: "vscode",
    title: trUi("切换行注释", "Toggle line comment"),
    value: "Ctrl+/",
    detail: trUi("快速注释或取消注释当前行/选中区域。", "Comment or uncomment the selected lines."),
    kind: "shortcut",
    tags: ["edit"],
    source: "builtin",
  },
  {
    id: "vscode-debug",
    category: "vscode",
    title: trUi("开始调试", "Start debugging"),
    value: "F5",
    detail: trUi("按当前 launch 配置启动调试。", "Launch the active debug configuration."),
    kind: "shortcut",
    tags: ["debug"],
    source: "builtin",
  },
  {
    id: "vscode-sidebar",
    category: "vscode",
    title: trUi("切换侧边栏", "Toggle sidebar"),
    value: "Ctrl+B",
    detail: trUi("隐藏或显示左侧栏，给编辑器更多空间。", "Show or hide the primary sidebar."),
    kind: "shortcut",
    tags: ["layout"],
    source: "builtin",
  },
  {
    id: "docker-images",
    category: "docker",
    title: trUi("查看镜像", "List images"),
    value: "docker images",
    detail: trUi("列出本地镜像、标签和大小。", "Check local image tags, IDs and sizes."),
    kind: "command",
    tags: ["image"],
    source: "builtin",
  },
  {
    id: "docker-stop",
    category: "docker",
    title: trUi("停止容器", "Stop container"),
    value: "docker stop container_name",
    detail: trUi("优雅停止正在运行的容器。", "Request a graceful stop."),
    kind: "command",
    tags: ["container"],
    source: "builtin",
  },
  {
    id: "docker-rm",
    category: "docker",
    title: trUi("删除已停止容器", "Remove stopped container"),
    value: "docker rm container_name",
    detail: trUi("删除不再需要的停止容器，不会删除镜像。", "Remove the container and its writable layer."),
    kind: "command",
    tags: ["container", "clean"],
    source: "builtin",
  },
  {
    id: "docker-build",
    category: "docker",
    title: trUi("构建镜像", "Build image"),
    value: "docker build -t app:dev .",
    detail: trUi("基于当前目录 Dockerfile 构建镜像并打标签。", "Build from the current directory and tag the image."),
    kind: "command",
    tags: ["image", "build"],
    source: "builtin",
  },
  {
    id: "docker-pull",
    category: "docker",
    title: trUi("拉取镜像", "Pull image"),
    value: "docker pull postgres:16",
    detail: trUi("从镜像仓库下载指定版本镜像。", "Download the specified image tag."),
    kind: "command",
    tags: ["image"],
    source: "builtin",
  },
  {
    id: "docker-compose-down",
    category: "docker",
    title: trUi("停止 Compose 服务", "Stop Compose services"),
    value: "docker compose down",
    detail: trUi("停止并移除 compose 创建的容器和默认网络。", "Stop and remove the project containers and networks."),
    kind: "command",
    tags: ["compose"],
    source: "builtin",
  },
  {
    id: "docker-compose-logs",
    category: "docker",
    title: trUi("查看 Compose 日志", "Follow Compose logs"),
    value: "docker compose logs -f service_name",
    detail: trUi("跟随某个 compose 服务日志。", "Stream logs for one service."),
    kind: "command",
    tags: ["compose", "log"],
    source: "builtin",
  },
  {
    id: "docker-stats",
    category: "docker",
    title: trUi("查看容器资源", "Container usage"),
    value: "docker stats",
    detail: trUi("实时查看容器 CPU、内存、网络和磁盘 IO。", "Monitor CPU, memory and network activity."),
    kind: "command",
    tags: ["monitor"],
    source: "builtin",
  },
  {
    id: "node-ci",
    category: "node",
    title: trUi("按 lockfile 干净安装", "Clean install"),
    value: "npm ci",
    detail: trUi("CI 或干净环境中按 lockfile 精确安装依赖。", "Install from the lockfile after removing node_modules."),
    kind: "command",
    tags: ["deps", "ci"],
    source: "builtin",
  },
  {
    id: "node-test",
    category: "node",
    title: trUi("运行测试脚本", "Run tests"),
    value: "npm test",
    detail: trUi("执行 package.json 中的 test 脚本。", "Run the test script in package.json."),
    kind: "command",
    tags: ["test"],
    priority: true,
    source: "builtin",
  },
  {
    id: "node-build",
    category: "node",
    title: trUi("运行构建脚本", "Build package"),
    value: "npm run build",
    detail: trUi("构建生产包，也是提交前常用验证命令。", "Run the build script."),
    kind: "command",
    tags: ["build"],
    priority: true,
    source: "builtin",
  },
  {
    id: "node-lint",
    category: "node",
    title: trUi("运行 lint", "Run lint"),
    value: "npm run lint",
    detail: trUi("检查代码风格和常见错误，具体规则由项目配置决定。", "Run the configured code checks."),
    kind: "command",
    tags: ["lint"],
    source: "builtin",
  },
  {
    id: "node-pnpm-install",
    category: "node",
    title: trUi("pnpm 安装依赖", "Install with pnpm"),
    value: "pnpm install",
    detail: trUi("使用 pnpm 根据 lockfile 安装依赖。", "Install dependencies using pnpm."),
    kind: "command",
    tags: ["deps", "pnpm"],
    source: "builtin",
  },
  {
    id: "node-pnpm-dev",
    category: "node",
    title: trUi("pnpm 启动开发服务", "Start with pnpm"),
    value: "pnpm dev",
    detail: trUi("很多 pnpm 项目的本地开发入口。", "Run the dev script using pnpm."),
    kind: "command",
    tags: ["dev", "pnpm"],
    source: "builtin",
  },
  {
    id: "node-cache",
    category: "node",
    title: trUi("清理 npm 缓存", "Clean npm cache"),
    value: "npm cache verify",
    detail: trUi("检查并修复 npm 缓存，安装异常时可先尝试。", "Force cache cleanup only when needed."),
    kind: "command",
    tags: ["cache", "deps"],
    source: "builtin",
  },
  {
    id: "node-npx",
    category: "node",
    title: trUi("临时运行包命令", "Run a package CLI"),
    value: "npx package-name",
    detail: trUi("不全局安装也能执行包提供的 CLI。", "Run a package command without installing it globally."),
    kind: "command",
    tags: ["cli"],
    source: "builtin",
  },
];

export function toCustomCategory(category: MemoryCategory): CustomMemoryCategory {
  const now = new Date().toISOString();
  return {
    id: category.id,
    name: category.name.trim(),
    subtitle: category.subtitle.trim(),
    accent: category.accent,
    createdAt: category.createdAt ?? now,
    updatedAt: now,
  };
}

export function toCustomItem(item: MemoryItem): CustomMemoryItem {
  const now = new Date().toISOString();
  return {
    id: item.id,
    category: item.category,
    title: item.title.trim(),
    value: item.value.trim(),
    detail: item.detail.trim(),
    kind: item.kind,
    tags: normalizeTags(item.tags),
    priority: Boolean(item.priority),
    createdAt: item.createdAt ?? now,
    updatedAt: now,
  };
}

export function mergeQuickMemoryData(data: QuickMemoryData): MergedQuickMemoryData {
  const customCategories: MemoryCategory[] = data.customCategories.map((category) => ({
    ...category,
    source: "custom",
  }));
  const categoryIds = new Set([...BUILTIN_CATEGORIES, ...customCategories].map((category) => category.id));
  const customItems: MemoryItem[] = data.customItems
    .filter((item) => categoryIds.has(item.category))
    .map((item) => ({
      ...item,
      source: "custom",
    }));

  return {
    categories: [...BUILTIN_CATEGORIES, ...customCategories],
    items: [...BUILTIN_MEMORY_ITEMS, ...customItems],
    order: data.order ?? {},
    copyCounts: data.copyCounts ?? {},
  };
}

export function getOrderedCategoryItems(
  category: CategoryId,
  items: MemoryItem[],
  orderState: OrderState
): MemoryItem[] {
  const baseItems = items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.category === category)
    .sort((a, b) => {
      const priorityDiff = Number(Boolean(b.item.priority)) - Number(Boolean(a.item.priority));
      if (priorityDiff !== 0) return priorityDiff;
      return a.index - b.index;
    })
    .map(({ item }) => item);
  const validIds = new Set(baseItems.map((item) => item.id));
  const savedOrder = (orderState[category] ?? []).filter((id) => validIds.has(id));
  if (savedOrder.length === 0) return baseItems;

  const byId = new Map(baseItems.map((item) => [item.id, item]));
  const ordered = savedOrder.flatMap((id) => {
    const item = byId.get(id);
    return item ? [item] : [];
  });
  const missing = baseItems.filter((item) => !savedOrder.includes(item.id));
  return [...ordered, ...missing];
}

export function filterMemoryItems(items: MemoryItem[], query: string): MemoryItem[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return items;
  return items.filter((item) => {
    const haystack = [
      item.title,
      item.value,
      item.detail,
      item.kind,
      ...item.tags,
    ].join(" ").toLowerCase();
    return haystack.includes(normalized);
  });
}

export function parseTags(input: string): string[] {
  return normalizeTags(input.split(/[,\s]+/));
}

export function normalizeTags(tags: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const rawTag of tags) {
    const tag = rawTag.trim();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    result.push(tag);
  }
  return result;
}

export function createQuickMemoryId(prefix: string): string {
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

export function validateCategoryDraft(draft: CategoryDraft): string | null {
  if (!draft.name.trim()) return trUi("类别名称不能为空", "Enter a category name");
  if (!draft.accent.trim()) return trUi("强调色不能为空", "Select an accent color");
  return null;
}

export function validateItemDraft(draft: ItemDraft): string | null {
  if (!draft.title.trim()) return trUi("标题不能为空", "Enter a title");
  if (!draft.value.trim()) return trUi("内容不能为空", "Enter a value");
  return null;
}

export function deleteCustomCategory(data: QuickMemoryData, categoryId: string): QuickMemoryData {
  const itemIds = new Set(data.customItems.filter((item) => item.category === categoryId).map((item) => item.id));
  const copyCounts = { ...data.copyCounts };
  for (const id of itemIds) {
    delete copyCounts[id];
  }
  const order = Object.fromEntries(
    Object.entries(data.order)
      .filter(([key]) => key !== categoryId)
      .map(([key, ids]) => [key, ids.filter((id) => !itemIds.has(id))])
  );
  return {
    ...data,
    customCategories: data.customCategories.filter((category) => category.id !== categoryId),
    customItems: data.customItems.filter((item) => item.category !== categoryId),
    order,
    copyCounts,
  };
}

export function deleteCustomItem(data: QuickMemoryData, itemId: string): QuickMemoryData {
  const copyCounts = { ...data.copyCounts };
  delete copyCounts[itemId];
  return {
    ...data,
    customItems: data.customItems.filter((item) => item.id !== itemId),
    order: Object.fromEntries(
      Object.entries(data.order).map(([category, ids]) => [category, ids.filter((id) => id !== itemId)])
    ),
    copyCounts,
  };
}
