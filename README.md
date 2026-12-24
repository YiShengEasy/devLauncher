# DevLauncher

DevLauncher 将应用、文件、常用命令和项目放在同一个键盘启动器里。按快捷键呼出键盘，按下绑定的键即可执行操作。也可以直接搜索应用、文件和内置工具。

[下载桌面版](https://github.com/YiShengEasy/devLauncher/releases/latest) · [远程办公指南](app/codex-remote/README.md) · [部署 DevLauncher Server](devlauncher-server/README.md)

## 安装

| 系统 | 安装方式 |
| --- | --- |
| macOS · Apple Silicon | 打开 DMG，将 DevLauncher 拖入「应用程序」。也可解压 Mac ZIP 后移动应用。 |
| Windows · x64 | 解压 Windows ZIP 或 7z 到固定目录，运行 `DevLauncher.exe`。保留同目录的 DLL 和资源文件。 |

首次使用截图、录屏或远控时，按系统提示授予相应权限。在 macOS 上，查看画面需要「屏幕录制」权限，控制键鼠需要「辅助功能」权限。

## 第一次使用

1. 呼出虚拟键盘，选择「日常办公」「开发者」或「空白键盘」。
2. 点击空键，搜索应用或浏览文件，保存绑定。再次呼出键盘，按下对应键启动。
3. 打开搜索，输入「截图」「剪贴板」「终端」或「项目工作台」。点击结果右侧的更多操作，可将工具绑定到键盘。
4. 在「设置 → 入口」调整快捷键。需要在其他应用中直接触发的按键，可将生效范围设为「全局」。

| 操作 | macOS | Windows |
| --- | --- | --- |
| 显示或隐藏启动器 | 双击 Ctrl 或 Option + J | Ctrl + Alt + J |
| 搜索 | Option + K | Ctrl + Alt + K |
| 剪贴板历史 | Option + V | Ctrl + Alt + V |
| 切换键盘页 | Tab / Shift + Tab | Tab / Shift + Tab |
| 关闭当前工具 | Esc | Esc |

## 哪些功能需要服务器

**日常桌面操作和局域网互传无需部署服务器。** 公开版默认使用本地功能。需要跨网连接时，可接入自己或团队管理的 DevLauncher Server。

| 使用场景 | 所需服务 |
| --- | --- |
| 启动应用、搜索、快捷键、截图标注、录屏、剪贴板、文件库、令牌和终端 | 本机运行 |
| 项目工作台、命令和工作流 | 本机运行。项目使用的开发工具和外部服务由项目配置决定 |
| 手机与 Mac 在同一局域网互传文件 | Mac 启动本地服务，手机浏览器扫码配对 |
| 跨设备同步和恢复配置 | Sync API 与 PostgreSQL，可单独部署 |
| 公网手机远程办公、设备组与电脑互控 | Connect、HTTPS 网关与远程网页。直连受限时使用 TURN 或网关转发 |
| 手机访问 Codex 会话 | 远程办公连接及电脑端已配置的 Codex |
| 独立 IPv4 直连诊断 | Direct Check，按需启用 |

### 局域网互传

手机和 Mac 连入同一网络。在 Mac 搜索「文件互传」，选择「原生互传」，核对本机地址后点击「生成证书并开启」。在手机上核对并信任公钥证书，扫码配对。回到 Mac 为该设备开启文件访问，选择共享目录和读写权限。

### 公网远程办公

在有公网 IPv4 的 Linux 主机上安装 Docker Engine、Compose v2、Bash 和 OpenSSL 3。将 `devlauncher-server` 目录复制到主机，按[部署指南](devlauncher-server/README.md)放行端口后运行：

```bash
cd devlauncher-server
./deploy.sh
```

默认使用域名。将 `connect`、`remote` 和 `turn` 三条 A 记录指向同一公网 IPv4。没有域名时，在域名提示处直接回车，使用公网 IPv4。填写证书联系邮箱后，服务会自动申请和续期 HTTPS 证书。

在每台电脑上[导入服务器配置](app/codex-remote/README.md#连接自建服务器)，重启应用和后台。管理员运行 `./deploy.sh bootstrap` 获取首台电脑的一次性邀请码。首台电脑成为组主后，可邀请其他设备。手机打开部署时显示的网页地址配对。

### 云同步

管理员在服务器目录执行 `./deploy.sh sync-key` 生成同步密钥。进入桌面端「设置 → 云同步」，填写远程网页的 HTTPS 根地址及密钥，点击「保存密钥」和「刷新状态」。从第一台电脑上传快照，再在其他电脑上使用同一地址和密钥恢复。

同步密钥用于读取和写入快照，请妥善保存。快照可能包含动态验证码的原始密钥。服务器管理员应限制数据库和备份的访问权限。

## 帮助

- [远程访问、设备授权与常见问题](app/codex-remote/README.md)
- [服务部署、证书与维护](devlauncher-server/README.md)
- [提交问题](https://github.com/YiShengEasy/devLauncher/issues)
