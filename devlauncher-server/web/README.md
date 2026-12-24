# DevLauncher 手机网页与桌面查看器

在本目录构建独立静态站点。手机网页位于 `/`，桌面查看器位于 `/desktop/`。静态站点后端使用 Nginx 监听容器内 80 端口，外部访问通过同源 HTTPS 网关完成。配对、文件、消息、设备组、WebSocket 与会话请求由网关转发给 Connect。

## 本地检查

安装 Node.js 24 和 npm 后执行以下命令。测试使用模拟响应，不会联系中继服务。

```sh
npm ci
npm test
npm run build
REMOTE_HOST=remote.example.org TURN_HOST=turn.example.org PUBLIC_IP=192.0.2.1 \
  sh configure.sh dist/runtime-config.js
```

将 `dist/` 部署到网关的静态站点目录时，需要保留 `runtime-config.js`。该文件通过普通脚本在应用模块之前加载，独立于网页构建产物及 Service Worker 缓存。容器启动会自动生成该文件。

## 容器配置

默认使用域名。将 `REMOTE_HOST` 和 `TURN_HOST` 填为小写完整域名，`PUBLIC_IP` 填为部署节点的公网 IPv4。示例中的文档保留地址仅供测试。三项配置均可由浏览器读取。生产部署请使用服务器项目根目录的 Compose 文件。变更配置后重建容器实例并刷新网页即可，无需重新编译。

没有域名时，可将 `REMOTE_HOST` 和 `TURN_HOST` 都设为 `PUBLIC_IP` 的值。三项均填写同一 IPv4，省略协议和端口。网关和 TURN 的证书须受客户端信任，且证书的 IP 地址使用者备用名称（IP SAN）须包含该地址。以下是静态站点配置示例。

```sh
REMOTE_HOST=192.0.2.1 TURN_HOST=192.0.2.1 PUBLIC_IP=192.0.2.1 \
  sh configure.sh dist/runtime-config.js
```

手机网页和桌面查看器分别从 `https://192.0.2.1/` 和 `https://192.0.2.1/desktop/` 访问。两者均使用 HTTPS 443，桌面通过同源 WSS 连接。切换域名或 IP 后，浏览器会使用新的来源，需要重新配对。

- 设备组与一次性交接仅在 `https://REMOTE_HOST` 对应的来源启用。网关应保留该请求的 Host。
- STUN 使用 `PUBLIC_IP:3478`。TURN 接受配置内的 IP 或 TURN 主机的 3478 UDP/TCP 地址，以及 TURN 主机的 5349 TLS 地址。中继候选端口限定为 49160 至 49257。
- 仅通过已配对的同源 API 申请短期 TURN 凭据。请将服务端密钥留在签发端及 Coturn。
