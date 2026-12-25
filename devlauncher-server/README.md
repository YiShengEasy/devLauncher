# DevLauncher Server

DevLauncher Server 为手机远程办公、远程桌面、设备组、文件转发和云同步提供自建服务。标准模式使用一个 Docker 容器，优先直连，必要时通过安全 WebSocket 转发。管理后台可查看设备、最近活动、授权记录、证书、数据库和快照占用。

## 一键安装

准备一台 Linux 主机，安装 Docker Engine、Compose v2、Python 3.9+ 和 curl。当前账号需要有 Docker 操作权限。安装程序会校验服务端源码包的 SHA-256，在本机构建镜像。首次构建需要访问 GitHub、Docker Hub、Debian 软件源、Go 模块源、PyPI 和 npm。

在希望保存服务的父目录运行以下命令。

```sh
curl -fsSL https://github.com/YiShengEasy/devLauncher/releases/latest/download/install.sh | sh
cd devlauncher-server
./install.sh logs
```

已下载并解压服务端源码包时，进入其中的 `devlauncher-server` 目录，运行 `./install.sh` 即可。仅检查部署方案可执行 `./install.sh check`。

| 首次安装时的主机端口 | 默认方案 | 需要完成的配置 |
| --- | --- | --- |
| TCP 80 和 443 均空闲 | 独立模式 | 放行 TCP 80 和终端显示的 HTTPS 端口，默认从 17443 起查找 |
| 任一已占用 | 反向代理模式 | 将 `.local/nginx.conf` 中的 location 加入同机 HTTPS 站点，检查配置后重载网关 |

端口占用并不代表已有可用的代理。若只有 443 被占用、80 空闲，也可以手动选择独立模式。以下示例在解压后的源码目录执行，任选一种。

```sh
# 独立部署，公网访问 https://desk.example.org:18443
./install.sh --mode standalone --port 18443

# 现有 HTTPS 网关监听 443，转发到 http://127.0.0.1:18080
./install.sh --mode proxy --port 18080 --public-port 443
```

独立模式使用 HTTP-01 自动申请和续期证书。若通过 `--http-port` 改变本机验证端口，仍须将公网 TCP 80 的验证请求转发到该端口。反向代理模式由网关管理证书和续期，使用独立站点根路径，保留原始 Host、端口和 WebSocket 升级头。详见[安装和升级参数](install.md)。

## 首次设置

1. 默认使用域名，将 A 记录指向服务器公网 IPv4。没有域名时在向导中留空，使用稳定的公网 IPv4。
2. 运行 `./install.sh logs` 查看一次性安装码。独立模式打开 `https://公网IP:端口/setup/`，核对浏览器临时证书的 SHA-256 指纹与日志完全一致后再继续。初始化前重启会更换指纹和安装码。代理模式直接使用网关的正式 HTTPS 地址访问 `/setup/`。
3. 填写安装码、地址和至少 12 个字符的管理员密码。独立模式还需证书邮箱。保存后等待正式证书生效，浏览器正常信任证书后再登录同一地址下的 `/admin/`。独立模式签发失败时，每 30 分钟自动重试。
4. 在桌面端「远程办公服务器」输入完整 HTTPS 根地址，或选择、粘贴后台生成的二维码图片。二维码只包含公开地址。核对地址，测试连接，停止远程后台并点击「验证并保存」。重新启动应用和后台。

- 在控制台生成首台电脑邀请码，在 5 分钟内加入设备组。其他成员由组主邀请。手机打开服务器 HTTPS 根地址配对，远程桌面入口为 `/desktop/`。
- 如需云同步，在控制台创建同步密钥并立即保存。在桌面「设置 → 云同步」填写同一个 HTTPS 根地址和密钥。
- 管理控制台独立登录，可查看设备、最近活动、授权记录、证书有效期、数据库与快照占用。登录有效期两小时，再次登录会注销之前的管理会话。

## 高性能模式

需要在直连受限的网络使用 WebRTC 媒体中继时，额外放行 UDP 和 TCP 3478、TCP 5349、UDP 49160–49257。主机需支持 nftables。只有 TURN 容器使用 NET_ADMIN，带宽预算可通过环境变量 TURN_BYTES_PER_SECOND 调整。

```sh
./install.sh --performance
```

代理模式还需指定 `--tls-dir /path/to/certs`，目录中提供匹配站点的 `fullchain.pem` 和 `privkey.pem`，并随网关续期同步更新。切回标准模式运行 `./install.sh --standard`。模式或外部端口改变后请在客户端重新验证、保存并重启。

## 升级和维护

在原安装目录执行 `./install.sh update`。安装器在旧服务运行时构建新版镜像，切换时短暂停机，备份数据并检查新服务健康状态。若启动检查失败，安装器会尝试恢复旧版和数据。请提前确认磁盘空间充足，安排维护时间并独立备份。

- `./install.sh status` 查看容器，`./install.sh logs` 查看最近日志，`./install.sh stop` 停机。
- 保护 `data/` 和 `.local/`，备份中可能含管理员密码摘要、证书私钥、设备信息和动态验证码密钥。请加密保存备份。
- 旧版 PostgreSQL 数据不会自动导入。
