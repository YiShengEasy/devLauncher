# DevLauncher Server

用一台带公网 IPv4 的 Linux 主机自建 DevLauncher 设备组、远程办公网页、信令与中继、云同步和直连诊断。复制整个 `devlauncher-server/` 目录即可构建，所有镜像构建上下文均在目录内。每个新实例独立生成数据库和中继密钥。

**客户端要求**　使用 DevLauncher 0.4.1 或更高版本，将部署后生成的配置文件保存到每台电脑的用户目录。云同步地址在客户端单独设置。

## 一键部署

请使用空闲的 Linux Docker 主机，安装 Docker Engine、Compose v2（支持 `up --wait`）、Bash 和 OpenSSL 3。内核需要支持 nftables，TURN 容器在独立网络命名空间内使用 `NET_ADMIN`。构建需要访问 Docker Hub、Debian、Go 和 npm 软件源。默认使用 Docker 桥接网络，部署前确认端口和子网空闲。

**默认采用域名部署。** 将 `connect`、`remote`、`turn` 三条 A 记录直接解析到同一个公网 IPv4，关闭域名代理。没有域名时可跳过 DNS 配置，改用公网 IP。两种模式都需要稳定的公网 IPv4，防火墙和 NAT 需按表中端口同号放行。

```bash
./deploy.sh
```

首次运行依次回答三个问题。

1. **域名后缀**　有域名就输入自己的后缀，例如 `example.org`。脚本生成三个子域名。**没有域名才直接回车**。DNS 解析失败、域名不完整或证书申请失败时，脚本报错并保留原配置。
2. **公网 IPv4**　脚本会尝试从本机网卡识别地址，确认它是外网可达的地址。云主机采用公网映射时请填写实际公网地址。
3. **证书邮箱**　填写联系邮箱开启自动申请和续期。只有事先安装自备证书时才能留空。

脚本生成 `.env`，申请证书，构建并启动容器，打印手机入口与健康检查地址。重复运行会沿用已有配置及数据卷。以下地址只用于示例。

| 入口 | 默认域名模式 | 无域名时的公网 IPv4 模式 |
| --- | --- | --- |
| 手机网页、云同步根地址 | `https://remote.example.org` | `https://192.0.2.88` |
| 设备协调 API | `https://connect.example.org` | `https://192.0.2.88:8443` |
| TURN TLS | `turn.example.org:5349` | `192.0.2.88:5349` |

## 开始使用

- **云同步**　运行 `./deploy.sh sync-key`，在桌面「设置 → 云同步」保存网页根地址与生成的密钥。先上传快照，再在另一台电脑用相同地址和密钥恢复。公网网关只放行已有密钥的同步接口。快照可能包含 TOTP 原始密钥，请保护数据库和备份。
- **设备组与远控**　先按[连接自建服务器](../app/codex-remote/README.md#连接自建服务器)导入配置并重启客户端和后台。在可信终端运行 `./deploy.sh bootstrap`，将一次性邀请码在 5 分钟内输入首台电脑。后续成员由组主邀请。手机打开脚本输出的网页入口配对，再在电脑端授权。兼容客户端可从网页根地址的 `/.well-known/devlauncher.json` 读取协调和中继地址。
- **本机工具和局域网互传**　可直接使用桌面端，无需启动本服务。完整功能对照见[桌面使用指南](../README.md#哪些功能需要服务器)。

| 公网端口 | 功能 |
| --- | --- |
| TCP 80、443 | 证书验证、HTTPS、WSS |
| TCP 8443 | 仅纯 IP 模式的设备协调 API |
| UDP 和 TCP 3478、TCP 5349 | STUN、TURN、TURN over TLS |
| UDP 49160–49257 | TURN 传输 |
| UDP 49258–49259 | 可选的独立直连诊断 |

## 自定义配置

无人值守部署可先 `cp .env.example .env`，替换示例值后执行 `./deploy.sh`。纯 IP 模式下将 `CONNECT_HOST=`、`REMOTE_HOST=`、`TURN_HOST=` 三行同时留空，仅填写实际 `PUBLIC_IP` 和邮箱。不要在这三行手写 IP 或端口。每行采用无引号的 `KEY=value`。仅使用小写域名，域名中不带协议或端口。脚本会为留空的 `POSTGRES_PASSWORD` 生成随机值。保管好生成的 `.env`，已有数据库的密码需在 PostgreSQL 中同步修改。

- `CONNECT_HOST` 提供设备目录 API，`REMOTE_HOST` 提供远程网页、WebSocket 与同步 API，`TURN_HOST` 用于中继 TLS，`PUBLIC_IP` 为客户端实际可达的公网 IPv4。
- `BRIDGE_PREFIX` 为 Docker 私有网段前三段，默认 `172.29.187`。网关占用该 /24 子网的 .10，Connect 仅信任该网关和回环来源传入的客户端地址。
- `TURN_BYTES_PER_SECOND` 为中继总出口预算，单位为字节每秒，默认 250000。持续超限会暂停新凭据签发，恢复后自动放行。诊断服务的两个 UDP 端口独立保留。

## HTTPS 证书

自动模式使用 Certbot 5.4.0 和 HTTP-01 验证，公网 TCP 80 在首次申请和后续续期时均需可达。域名模式申请同时覆盖三个域名的证书。公网 IP 使用 [Let’s Encrypt 短期证书](https://letsencrypt.org/2026/03/11/shorter-certs-certbot)，通过 IP SAN 校验。局域网地址和共享运营商 NAT 地址无法使用此模式。

Certbot 容器每 6 小时检查一次是否到续期时间，失败后 30 分钟重试。新证书通过地址、有效期和密钥匹配校验后才发布。Nginx 在 30 秒内重载，TURN 容器检测到变更后自动重启，正在中继的会话可能出现短暂中断。无需另配 cron。运行 `./deploy.sh compose logs --tail 30 certbot` 查看续期记录，或用 `./deploy.sh renew` 手动检查。

自备证书应覆盖三个域名或包含公网 IPv4 的 IP SAN。将完整证书链和无口令私钥放在 `.local/tls/fullchain.pem` 与 `.local/tls/privkey.pem`，私钥权限设为 600，`ACME_EMAIL` 留空并自行续期。先替换密钥，再替换证书链，随后运行 `./deploy.sh check`。

## 服务与数据

| 组件 | 实现及职责 | 持久化 |
| --- | --- | --- |
| [Connect](connect/README.md) | Go，设备组、授权、信令、HTTPS/WSS 请求转发和短期 TURN 凭据 | directory 卷中的 SQLite |
| [手机网页](web/README.md) | React、桌面查看器、运行时域名配置 | 无 |
| [网关](gateway/default.conf.template) | Nginx，TLS、来源校验、限流和路由 | 本地证书、challenge 卷 |
| [中继与带宽控制](turn/supervisor.py) | Debian 提供的 [Coturn](https://github.com/coturn/coturn)、Python、nftables | relay 卷中的随机密钥和暂停标记 |
| [直连诊断](direct-check/README.md) | Go，独立配对的 IPv4 测试，首次部署处于未初始化状态 | diagnostics 卷 |
| [云同步](sync-api/README.md) | Node.js、PostgreSQL 16，启动时创建表结构 | postgres 卷 |

直连诊断仅用于单独的诊断客户端，正常配对无需启用。需要时按子目录说明运行 `./deploy.sh compose run --rm direct-check init` 和 `./deploy.sh compose restart direct-check`。

## 检查与维护

通过 `./deploy.sh compose` 运行 Compose 子命令，脚本会按配置加载 IP 端口及证书服务。

- `./deploy.sh status` 查看实例。使用部署输出的 Connect 健康检查地址验证设备目录，浏览器访问手机网页并核对 `/runtime-config.js` 中的公开地址。
- `./deploy.sh check` 校验配置与证书。更新源码后再次执行 `./deploy.sh`，保留原有卷。停机用 `./deploy.sh compose down`，加上 `-v` 会删除项目卷。
- 迁移已有实例前分别备份配置、证书、SQLite、PostgreSQL 和密钥卷。向他人分发时使用干净源码。本目录的 `.env`、`.local/` 和数据库属于运行实例。
