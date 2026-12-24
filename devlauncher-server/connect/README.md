# DevLauncher Connect

Connect 负责设备组、授权、信令、远程页面与主机间的请求转发，以及签发短期 TURN 凭据。媒体中继由独立运行的 coturn 提供。使用上级目录的 Compose 启动完整服务。

## 初始化

在上级目录、服务健康后运行以下命令。

```sh
./deploy.sh compose exec connect /usr/local/bin/connect bootstrap
```

将输出的一次性邀请码在 5 分钟内输入第一台电脑的设备组界面。只在设备目录为空时可初始化，重复执行会替换上一次未使用的初始化码。后续成员由组主邀请。请妥善保管邀请码和数据库备份。

## 部署参数

| 变量 | 用途 |
| --- | --- |
| `CONNECT_HOST` | 设备目录 API 的域名，如 `connect.example.org` |
| `REMOTE_HOST` | 网页和 WebSocket 的独立域名，如 `remote.example.org` |
| `TURN_HOST` | coturn TLS 证书匹配的域名，如 `turn.example.org` |
| `PUBLIC_IP` | coturn 对外通告的公网 IPv4 地址 |
| `TRUSTED_PROXY_IP` | 可选，允许传递客户端地址的反向代理固定内网 IP；缺省仅信任回环地址 |

优先使用上表中的域名配置。无域名时，使用同一公网 IPv4 和覆盖该 IP 的可信证书。下例为部署脚本传给容器的环境变量。使用上级目录的部署脚本时，只需填写 PUBLIC_IP，三个域名字段均留空。

```dotenv
PUBLIC_IP=192.0.2.1
CONNECT_HOST=192.0.2.1:8443
REMOTE_HOST=192.0.2.1
TURN_HOST=192.0.2.1
```

纯 IP 模式下，目录 API 使用 HTTPS 8443，网页使用 HTTPS 443，TURN TLS 使用 5349。网关向目录 API 转发时必须保留 Host 中的 `8443` 端口，网页 Host 只含 IP。证书的 SAN 必须包含该 IP。

域名只填主机名。网关终止 HTTPS，保留原始 Host 与 Origin，覆盖传入的 `X-DL-Observed-IP`。容器监听内部端口 17863，仅供网关访问。容器默认启用桌面路由，以 UID 65532 运行，SQLite 数据保存在 `/data/devices.db`，需挂载可写的持久化数据卷。使用只读共享卷读取 `/run/devlauncher-connect/turn_secret`，与 coturn 使用相同密钥。该目录存在 `turn-paused` 文件时暂停新签发，已建立连接可能继续传输。

## 本地验证

```sh
go test ./...
go vet ./...
```

常规测试使用保留示例域名与临时数据库。带有 `turnintegration` 构建标签的联调测试另需受控测试环境。
