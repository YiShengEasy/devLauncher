# DevLauncher Server

一个 Docker 容器提供手机远程办公、桌面控制、设备组、文件转发、云同步和管理控制台。标准模式只开放 TCP 80、443，优先使用可用的直连，必要时经 HTTPS 网关使用 WSS。设备目录和同步快照共用 SQLite。

## 安装

准备一台有稳定公网 IPv4 的 Linux 主机，安装 Docker Engine 和 Compose v2。将此目录复制到主机，确保 TCP 80 和 443 空闲，防火墙、安全组和 NAT 均允许公网访问这两个端口。首次从源码构建需要访问 Docker Hub、Debian 软件源、Go 模块源、PyPI 和 npm。

**默认使用域名。** 将一个完整域名（如 `desk.example.org`）的 A 记录直接指向服务器，关闭代理。没有域名时在向导中将域名留空。

```sh
cd devlauncher-server
./deploy.sh
```

Linux ARM64 主机也可下载同一版本的 `DevLauncher-Images_0.4.2_linux_arm64.tar.gz`，放入解压后的服务端目录，使用以下命令替代源码构建。证书签发和续期仍需联网。

```sh
docker load -i DevLauncher-Images_0.4.2_linux_arm64.tar.gz
docker compose up -d --no-build --pull never
```

### 初始化

1. 在服务器终端运行 `./deploy.sh logs`，查看最新的临时证书 SHA-256 指纹和一次性安装码。
2. 浏览器打开 `https://服务器公网IP/setup/`。首次安装使用临时自签名证书。先在浏览器查看证书详情，逐字核对日志中的指纹，确认一致后再继续。指纹不一致时立即停止。安装前重启会更换指纹和安装码。
3. 填入安装码、完整域名、公网 IPv4、证书邮箱和至少 12 个字符的管理员密码。保存后服务器自动申请正式证书，期间网页短暂离线。
4. 等待浏览器正常信任正式证书，再打开 `https://desk.example.org/admin/` 登录。纯 IP 模式下将域名替换为公网 IPv4。首次配置完成后安装码失效。

域名解析或签发失败时保留所选地址，修复 DNS 或网络后每 30 分钟自动重试。TCP 80 用于 HTTP-01 验证，平时可能没有监听。公网 IP 使用短期证书。每 6 小时检查续期，HTTPS 自动重载有效证书。域名和公网 IP 均需要能通过公网验证。

## 连接设备

请安装 DevLauncher 0.4.2 或更高版本。

- 管理员在 `/admin/` 下载 `server.json`。macOS 保存到 `~/.devlauncher/server.json`，Windows 保存到 `%USERPROFILE%\.devlauncher\server.json`。先停止远程后台，再重启客户端和后台。
- 在控制台生成首台电脑邀请码，在 5 分钟内加入设备组。其他成员由组主邀请。手机打开服务器 HTTPS 根地址配对，远程桌面入口为 `/desktop/`。
- 如需云同步，在控制台创建同步密钥并立即保存。在桌面「设置 → 云同步」填写同一个 HTTPS 根地址和密钥。
- 管理控制台独立登录，可查看设备、最近活动、授权记录、证书有效期、数据库与快照占用。登录有效期两小时，再次登录会注销之前的管理会话。

## 高性能模式

需要在直连受限的网络使用 WebRTC 媒体中继时，额外放行 UDP 和 TCP 3478、TCP 5349、UDP 49160–49257。主机需支持 nftables。只有 TURN 容器使用 NET_ADMIN，带宽预算可通过环境变量 TURN_BYTES_PER_SECOND 调整。

```sh
./deploy.sh performance
```

使用已导入的 ARM64 镜像时，改用 `docker compose -f compose.yaml -f compose.performance.yaml up -d --no-build --pull never`。

高性能模式保留同一域名、控制台、数据库和证书。切回标准模式运行 `./deploy.sh standard`，可关闭额外端口。切换后重新下载并导入配置，重启客户端与后台。TURN 重载证书时中继连接可能短暂中断。

## 维护

- `./deploy.sh status` 查看容器，`./deploy.sh logs` 查看最近日志，`./deploy.sh stop` 停机。更新源码后按原模式重新部署。
- 停机后完整备份 `data/`，恢复时保留文件属主和权限。该目录包含管理员密码摘要、设备数据库、同步快照和证书私钥。快照可能含动态验证码密钥，请加密保存备份。
- 旧版 PostgreSQL 数据不会自动导入。请使用独立目录和独立主机进行新安装。
