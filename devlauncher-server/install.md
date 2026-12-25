# DevLauncher Server 安装与升级

在目标 Linux 服务器上运行命令。需要 Python 3.9 或更高版本、curl、本机 Docker Engine、BuildKit 和 Docker Compose v2。当前用户须有 Docker 权限和安装目录写权限。服务器需要能访问 GitHub、基础镜像仓库和软件依赖源。

## 安装

在计划存放服务的父目录运行以下命令。

```sh
curl -fsSL https://raw.githubusercontent.com/YiShengEasy/devLauncher/desktop-0.5.0/devlauncher-server/install.sh | sh
cd devlauncher-server
./install.sh logs
```

脚本下载服务端源码包，核对同一发布页的 SHA-256 清单，然后在本机构建镜像。可在管道右侧使用 `DL_INSTALL_DIR=/opt/devlauncher-server sh` 指定安装目录。已有源码包时，进入解压后的 `devlauncher-server` 目录，运行 `sh install.sh check` 查看方案，再运行 `sh install.sh`。下文参数也可通过管道右侧的 `sh -s -- 参数` 传入。

首次安装检查宿主机和 Docker 已发布端口。TCP 80 和 443 都空闲时选择独立模式，否则选择代理模式。端口占用只能提示可能已有网关，请确认实际用途。业务端口从 17443 到 17542 依次选择，显式指定的端口冲突时停止。脚本不会修改防火墙、DNS 或网关配置。

### 独立模式

```sh
./install.sh --mode standalone --port 18443
```

放行公网 TCP 80 和业务端口，域名解析到服务器，或直接使用公网 IPv4。打开 `https://域名或IP:18443/setup/`，核对日志中的临时证书指纹后再输入安装码。按向导填写域名或公网 IP，服务负责自动申请和续期证书。

公网 TCP 80 必须持续可达。若使用 `--http-port 18080`，需自行把公网 80 的 ACME 验证请求转发到该端口。外部 HTTPS 端口不同于宿主机业务端口时，用 `--public-port` 指定客户端实际访问的端口，并配置对应的 TCP 转发。

### 已有 HTTPS 网关

```sh
./install.sh --mode proxy --port 17443 --public-port 443
cat .local/nginx.conf
```

后端 HTTP 仅监听宿主机 `127.0.0.1:17443`。将生成的 location 放入本机 Nginx 独立 HTTPS 站点的 server 块，检查配置后重载。网关负责公网证书申请与续期。使用其他网关时同样要保留含端口的 Host，覆盖写入真实客户端 IP 和 HTTPS 协议头，支持 WebSocket 和长连接。容器内的回环地址指向容器自身，需确保代理可访问宿主机回环地址。

打开 `https://域名/setup/`，使用日志中的安装码。自定义外部端口时，网关和 `--public-port` 保持一致，访问地址也要包含端口。完成后可在客户端填写外部 HTTPS 地址或扫码配置。

### 高性能模式

追加 `--performance` 启用 TURN，另需开放 TCP 3478、5349，UDP 3478 和 49160–49257。代理模式还需提供专用证书目录。

```sh
./install.sh --mode proxy --performance --tls-dir /opt/devlauncher-tls
```

目录只读挂载，需提供可直接读取的 `fullchain.pem` 和 `privkey.pem`，续期时同步更新。避免使用指向挂载目录外的符号链接。恢复标准模式用 `./install.sh --standard`。

## 升级与维护

```sh
./install.sh status
./install.sh update
./install.sh logs
```

升级获取 GitHub 最新正式版，沿用已有模式与端口。指定本机可信源码可用 `./install.sh update --source /绝对路径/devlauncher-server`，请长期保留该目录。使用 `./install.sh stop` 停止服务，再次运行 `./install.sh` 会重新构建并启动。多实例使用不同安装目录和 `--project` 名称。

升级前先独立备份。新镜像构建完成后会短暂停服，在 `.local/backups/` 保存部署配置及数据快照。新版本启动或内部健康检查失败时，脚本尝试恢复旧数据和镜像。该检查不覆盖公网路由和证书，请另行从客户端验证连接。保留旧镜像、安装目录、数据卷和足够磁盘空间。妥善保护 `data/`、`.local/` 及日志中的私密信息。

原版 0.4.2 使用默认 80 和 443 端口的 Compose 部署，可在原安装目录保留原配置和容器，备份后运行以下命令。自定义编排、外部数据库或其他部署方式需单独评估迁移。

```sh
curl -fsSL https://raw.githubusercontent.com/YiShengEasy/devLauncher/desktop-0.5.0/devlauncher-server/install.sh | DL_INSTALL_DIR="$PWD" sh -s -- update
```

如需自定义软件源，构建时可设置 `DL_BUILD_DEBIAN_MIRROR`、`DL_BUILD_GOPROXY`、`DL_BUILD_NPM_REGISTRY` 和 `DL_BUILD_PIP_INDEX_URL`，请使用可信且不含凭据的 HTTPS 地址。
