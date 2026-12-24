# Direct Check 直连检测

该服务为一台 Mac 与一台手机协调 WebSocket 配对和短时 UDP 对照测试。每个实例支持一对设备，运行状态和待测会话保存在内存里。普通设备组、TURN 凭据和文件同步由其他服务处理。

## 启用与配对

优先设置 `REMOTE_HOST=remote.example.org`，替换为实际的 HTTPS 主机名。无域名时填公网 IPv4，如 `REMOTE_HOST=192.0.2.1`，并使用覆盖该 IP 的可信证书。两种方式都使用 HTTPS 443，只填主机名或 IP。给容器的 `/data` 挂载持久卷，确保 UID 和 GID 10001 可以读写。每个实例单独使用一个数据卷。首次启动时服务已监听，`/ready` 与业务路径会返回 503。在服务器项目根目录运行以下命令。

```sh
./deploy.sh compose run --rm direct-check init
./deploy.sh compose restart direct-check
```

初始化命令在终端显示一次 Mac 令牌和 8 位手机配对码。将它们分别交给兼容的 Mac 和手机直连检测客户端，配对码有效期为 5 分钟。仅在受信终端运行，避免把输出存入日志。服务把两者的摘要和配对截止时间写入 `config.json`。首次成功配对后，把手机长期令牌的摘要写入 `phone`。初始化拒绝覆盖已有配置或手机状态。需要重新配对时，先停止实例，妥善归档原数据卷，换用新的空卷并重新初始化两端。

## 网络与网关

- 内部 TCP 17868 监听 `0.0.0.0`。只允许受信任的 HTTPS 网关访问，避免直接发布该端口。网关必须用实际连接来源覆盖 `X-DL-Observed-IP`，检测仅支持公网 IPv4 客户端。多层代理部署需要在可信边界正确还原客户端地址。
- UDP 49258 和 49259 需要同号映射到公网主机，并从同一地址的 TURN 分配范围中排除。防火墙需允许测试期间的出站 UDP 与返回报文。
- 内部 `GET /ready` 返回 Mac 在线、测试中和已配对标志。它仅供内部状态检查。
- 如需提供自建安卓包，将 `DirectCheck.apk` 与写有随机 32 位十六进制字符串的 `download` 放在数据卷中，重启后再按需代理对应下载路径。源码包未附带 APK。

在与 `REMOTE_HOST` 匹配的 Nginx HTTPS 站点中使用以下规则。仅在需要分发 APK 时启用第二个 location。

```nginx
location = /v1/direct-check {
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-DL-Observed-IP $remote_addr;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 120s;
    proxy_send_timeout 120s;
    proxy_pass http://direct-check:17868;
}
location ~ "^/v1/direct-check/[0-9a-f]{32}/DirectCheck[.]apk$" {
    access_log off;
    proxy_set_header Host $host;
    proxy_pass http://direct-check:17868;
}
```

## 独立构建与测试

在本目录使用 Go 1.26 和 `go.mod`、`go.sum` 锁定的依赖。测试需要可用的本机回环端口和空闲的 UDP 49258、49259。独立运行时应从专用可写数据目录执行二进制文件，配置文件均相对于工作目录读取。

```sh
go test ./...
go vet ./...
go build -o direct-check .
docker build -t devlauncher-direct-check .
```
