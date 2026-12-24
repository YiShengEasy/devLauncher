# DevLauncher Landing Page

独立静态官网。首屏介绍产品，可直接点选或拖动桌面文件，播放灵动岛归档演示。首次滚动到灵动岛、快捷启动、手机远程、文件整理和项目工作台时，页面会依次展示各自的示例操作。每个演示只自动播放一次，手动操作会接管当前板块，开启减少动态效果时仅手动播放。

Mac 灵动岛、文件库和手机预览共用一份页面内的示例文件。扫码与手机共用模拟设备状态，配对码仅包含示例文字。修改权限后重新扫码，新设备使用新权限，旧设备保留原有授权。配对范围为全部项目的个人设备默认开启文件访问，可按设备单独调整。无人操作时，模拟手机从扫码进入对话，再演示桌面授权、打开终端及移动指针。「我的」显示当前设备和连接权限。手机会话使用预设回复，Codex 示例会同步更新工作台结果。通过窗口内的环境菜单切换本地开发、测试联调或仅前端，配置文件和服务列表同步变化。点击排障入口可体验本地故障、修复和按原方案复验，复验只检查异常服务。启动、停止及排障均为离线演示。刷新页面即可重置。下载区提供 Apple Silicon Mac 和 Windows x64 的阿里云与 GitHub Releases 镜像。

页面展示开发版交互，下载链接指向 0.4.0 R2。灵动岛可查看 Codex 示例任务，键盘支持选择生效范围和组合键，文件预览可加入暂存区，工作台保留最近 12 条演示记录。选择全部项目且可操作的个人设备后，可在手机「桌面」里体验 15 分钟临时授权、触控板和文字输入。所有操作都在页面内完成，演示不连接真实设备，不注册系统快捷键。

页面不依赖后端 API、运行时环境变量或 React 构建链，适合直接发布到 GitHub Pages。

## GitHub Pages

当前 GitHub Pages 从 `gh-pages` 分支根目录提供服务。更新官网时需将 `website/dist` 同步到该分支，并同步阿里云官网。构建脚本会在产物根目录生成 `.nojekyll`，方便 GitHub Pages 直接托管静态资源。

访问地址：

```text
https://yishengeasy.github.io/devLauncher/
```

## 本地运行

```powershell
cd website
npm run dev
```

默认地址：

```text
http://localhost:5173
```

也可以直接用浏览器打开 `index.html` 预览。所有资源都使用相对路径，适配仓库子路径挂载。

## 后台运行并写日志

不打开 VSCode 时，推荐用脚本启动：

```powershell
cd website
npm run dev:start
```

常用命令：

```powershell
npm run dev:status
npm run dev:tail
npm run dev:stop
```

日志路径：

```text
website/logs/dev.log
website/logs/dev.err.log
```

## 构建

```powershell
npm run build
```

构建产物输出到：

```text
website/dist
```

## 交互验证

在能加载 Playwright 和 Chromium 的开发环境中运行。已有 Chrome 时可用环境变量 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 指定浏览器路径。

```sh
npm run build
npm run test:demos
```

测试覆盖六种屏宽、鼠标拖放和模拟触屏，验证导览跳转、桌面和手机预览联动、系统快捷键与排障示例切换、收录与撤销、文件搜索和预览、原始会话续聊和排队、模拟扫码和撤销授权、36 键分页与绑定、键盘搜索、工作台复验及动画。它只打开本地构建产物，无需启动桌面应用。

## 部署建议

GitHub Pages / Cloudflare Pages / Vercel / Netlify:

```text
项目根目录: website
构建命令: npm run build
输出目录: dist
Node.js: 20 或 22 LTS
```

如果直接使用 GitHub Pages Actions，保持输出目录为 `website/dist` 即可。
