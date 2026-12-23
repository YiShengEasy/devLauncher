# DevLauncher Connect

个人设备组协调服务。当前版本在 Easyxuan 通过 systemd 运行，仅监听 `127.0.0.1:17863`。独立 HTTPS 入口 [connect.example.invalid](https://connect.example.invalid/healthz) 已启用。公网健康检查通过，匿名读取设备返回 401。DevLauncher 兼容后台、手机 Web 和 Mac 灵动岛已接入。Easyxuan 已启用 TURN 短期凭据。现有配对、文件和桌面权限不迁移。

## 运维

- 在本目录执行 `go test -race ./...` 和 `go vet ./...`。执行 `bash deploy/push.sh` 测试并交叉构建 Linux amd64，上传到 easyxuan、校验并重启。失败时尝试恢复上一版程序和单元文件。数据库在 `/opt/devlauncher-connect/data/devices.db`，变更表结构前另做 SQLite 一致性备份。
- 在 ECS 执行 `curl -fsS -H 'Host: connect.example.invalid' http://127.0.0.1:17863/healthz`。通过 `journalctl -u devlauncher-connect` 查看服务错误和配对限流告警。
- 确认 connect A 记录指向 ECS 后，在服务器上从部署脚本目录执行 `sudo bash https.sh`。仅适用于现有 Podman 网关和 ACME webroot。首次启用会备份配置、追加独立虚拟主机、测试并平滑重载。失败时恢复原配置。续期钩子为 `/etc/letsencrypt/renewal-hooks/deploy/devlauncher-connect`。回退前检查备份后是否另有网关变更，保留挂载文件的 inode。
- 首台设备仅能通过 ECS 上的 `sudo -u dlconnect /opt/devlauncher-connect/bin/devlauncher-connect bootstrap` 生成 5 分钟一次性邀请。仅在无有效设备时可用。不要把输出放入日志、查询参数或聊天记录。组有效期为 7 天，到期需重新初始化。
- 独立安装默认不加载 TURN 密钥。Easyxuan 通过 systemd 指定 `-turn-key` 指向受限的 Coturn REST 密钥文件。凭据最长五分钟。撤销后停止发新凭据，已发凭据及已建立的数据通道需另行处理，业务端必须独立执行撤权。

## 多组本地联调

默认启动仍使用单组入口。多组功能限本机隔离验证，不接入生产数据、代理或真实 TURN 密钥。安装好 `app` 的依赖后，在 `connect` 执行 `go test -race -tags portalintegration -count=1 -timeout=75s ./...`。测试自动创建内存库、回环 TLS 服务和五个本地 Node 网关，结束后关闭。桌面测试用回声端点，WebRTC 数据通道使用本地实际连接。

手动联调使用 `-group-lab -db <独立测试库路径>`，仅监听 `127.0.0.1:17864`。同样的参数加子命令 `bootstrap-group` 签发一次性建组码。每个新组独立申请，码仅交给对应测试客户端。实验模式拒绝默认生产库路径和 `-turn-key`，仅接受空库或已有 DLAB 标记的测试库。默认模式拒绝读取 DLAB 测试库。

| 环节 | 测试协议 |
|---|---|
| 目录 | 协调域名下 `POST /v2/groups` 使用建组码。成员用 `/v2/invites`、`/v2/enroll` 和 `/v2/members/approve`。已批准设备用 `GET /v2/devices` 查询同组设备 |
| 注册 | 目标用设备凭据请求 `POST /v2/hosts/start`，再携带凭据和 `X-DL-Generation` 向网页域名的 `/v2/portal` 注册 WSS。换代使该目标的旧会话失效 |
| 批准 | 来源向协调域名 `POST /v2/sessions` 提交目标 id 和单项 purpose（pair、chat、desktop、files）。目标从 `/v2/sessions/inbox` 获取请求，经 `/v2/sessions/approve` 确认会话 id、注册代次和用途 |
| 交接 | 来源向 `/v2/sessions/handoff` 申请一次性码，浏览器同源 POST 到网页域名 `/v2/handoff`。从发起到兑换最多 60 秒。兑换后使用独立 HttpOnly Cookie 和 `/s/{id}/` 路径，仍检查目标本机的配对和业务权限 |
| 结束 | 会话自申请起最多 5 分钟且受两端成员到期时间限制。任一端可调用 `/v2/sessions/close`。撤权、退组和目标换代都会断开对应会话。重启不保留临时会话 |

## 设备组桌面灰度

默认关闭。既有目录的 `-desktop-routes` 仅开放设备查询、心跳、主机注册、配对和桌面会话所需的 v2 接口。实验建组、通用数据通道和 v2 TURN 签发仍限实验环境。`POST /v2/sessions/list` 接收空对象，返回本组可用目标和调用成员参与的配对、桌面请求。

1. 先在隔离环境检查 [Nginx 模板](deploy/remote/remote.conf) 和新版网页资源，执行 `nginx -t`，验证 `/v2/portal`、`/v2/handoff` 与 `/s/{id}/` 下的 HTTP 和 WSS 转发。确认灰度范围后再对既有目录启用服务端开关。
2. 两端 Mac 的后台分别读取 `~/Library/Application Support/DevLauncher/codex-remote/desktop-routes-origin`。使用当前用户所有、权限 0600、小于 512 字节的普通文件。首行写 `https://remote.example.invalid`，第二行写该实例原有的 HTTPS `--origin` 值。后台启动时读取，独立于二维码开关 `portal-origin`。停止灰度时撤下文件并重启相应后台，服务端去掉参数后重启会结束临时会话。
3. 本地复测先在 `app` 执行 `npm run build:remote`。安装可供 Node 解析的 Playwright 及 Chromium 后，在 `connect` 执行 `DL_TEST_ROUTE_BROWSER=1 go test -race -tags portalintegration -count=1 -timeout=75s ./...`。可通过 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 指定浏览器。测试使用临时回环 TLS 服务、独立浏览器上下文和模拟桌面，不经过线上入口。

完整验收边界见[统一远程实施方案](../docs/features/remote-access/multi-group-plan.md)。

## 单组接口

除访活 GET /healthz 外均为 POST JSON，无参数传 `{}`。固定 Host 为 `connect.example.invalid`，仅接受同源或原生端。除 enroll 外均使用 Authorization Bearer 设备令牌。设备名称仅供展示。客户端在系统安全存储中保存令牌，按设备完整 ID 确认审批。仅用测试环境演练初始化。手机由 Mac 兼容后台代管，入组时额外提交宿主设备 id，禁止通过手机入组流程兑换组主初始化邀请。

| 路径 | 请求与响应 |
|---|---|
| /v1/enroll | code、name 换取 device 和一次性返回的 token。成员需在五分钟内获批。全局一分钟十次失败后返回 429 |
| /v1/invite | 组主获取邀请 code 和 ttl，替换上次未使用的邀请 |
| /v1/devices | 返回设备列表，组主可见待批准成员 |
| /v1/approve、/v1/revoke | 组主提交成员 id，撤销时清空相关信令 |
| /v1/leave | 本人退出，包括尚未批准的成员。组主退出会解散整个组 |
| /v1/heartbeat | 每 15 秒调用，45 秒无更新不再显示在线 |
| /v1/favorite | id、on 设置自己的收藏 |
| /v1/send | signal 对象含 to、kind、session、data。offer 使用新随机会话 ID，16 至 96 个 URL 安全字符。对端 answer，双方各最多 32 条 candidate，close 为空数据。须有一端为组主 |
| /v1/poll | signals 队列读后移除，信令只留内存 90 秒。丢失时使用新会话重新协商 |
| /v1/relay | 组内在线主机为经批准且绑定到该主机的手机申请两端独立短期凭据。暂停期间拒绝新申请 |
| /v1/turn | signal.session 指定已应答的会话，未启用时返回 503。媒体、文件和对话均由客户端另行鉴权 |

云端审计只记录邀请、入组、审批及撤销的时间、动作和设备 ID，保留七天。与本机设备管理相互独立。

## 使用与验证

1. 打开 Mac 的「Codex 远程访问」个人设备页，选择「我的设备组」中的邀请按钮。每个邀请码限用一次，五分钟后失效。先在目标 Mac 启用兼容公网后台，或在手机原有的已配对浏览器里打开「我的」。
2. 另一台 Mac 输入邀请码。手机可扫码或在「我的设备」里输入码。核对申请人完整 ID 后由组主批准。设备组权限独立于各台电脑的本地配对、项目、桌面和文件权限。
3. 为其他电脑保存已核对的 HTTPS 根地址。手机浏览器和 Mac 各自保存快捷地址。可从 Mac 或灵动岛打开该电脑，也可在手机网页切换。不同电脑各自保持配对，首次访问仍要配对。新目标不继承原目标的访问权。
4. 只有已批准并且仍有有效本地个人配对的设备会收到公网直连能力标记。WebRTC 信令走当前配对的同源 HTTPS，云端提供设备目录和授权状态，当前不通过云端信令队列传输 SDP。STUN 仅用于发现映射。中继协商只接收指定端口池内的端口号，由 Mac 按固定中继地址构造候选。直连失败或持续高延迟时按需尝试 TURN，仍不可用时保留原 HTTPS 或 WSS。组内撤权停止组内直连，保留本机原有配对。停止全部本机访问需另行撤销本机配对。
5. 本机兼容后台将凭据按站点加密，包装密钥保存到 macOS 登录钥匙串。组有效期七天，到期后需要管理员重新初始化。当前原生局域网模式没有设备组功能。

在 app 目录运行 `node codex-remote/tests/p2p-loopback.mjs` 验证回环传输，追加 `--mapped` 仅允许公网映射候选。后者需要路由器支持 NAT 回环。异地验收仍需手机断开 Wi-Fi、切换 5G，检查实际连接标识、文件传输、远控回显与撤权。

## Easyxuan 中继运维

部署支持 /v1/relay 的协调服务后，在已配置 Coturn、nftables 和 eth0 出口的 ECS 上以 root 执行 `bash deploy/turn/install-turn.sh`。安装会重启协调服务。用 `systemctl is-active devlauncher-turn-guard devlauncher-connect coturn` 检查服务，查看 `nft list chain inet devlauncher_turn outbound` 和 `journalctl -u devlauncher-turn-guard` 核对流量与暂停记录。

公网出口仅对 Coturn 用户限速，超过 180 kB/s、48 kB 突发预算的包会被丢弃。连续三个 10 秒窗口各自丢弃超过 100000 字节且占比超过 12% 时，暂停新签发至少 120 秒，恢复后重新开放。已签发凭据按原期限过期。需要持续关闭签发时，将 `/etc/systemd/system/devlauncher-connect.service.d/turn.conf` 移出覆盖目录，执行 `systemctl daemon-reload` 并重启 devlauncher-connect，保留限速规则。

## 手机扫码入口

组主 Mac 主动连接 `remote.example.invalid/v1/portal`。个人、游客二维码在通道就绪后切换。组主授权到期或通道离线后，新二维码恢复 FRP 地址。已打开的浏览器需手动打开备用入口，两个域名分别配对和授权桌面。旧域名已有的有效配对继续可用。

1. 在仓库根目录运行 `bash connect/deploy/push.sh` 发布协调服务。在 app 目录执行 `npm run build:remote`，返回根目录执行 `bash connect/deploy/remote/push.sh --check`。
2. 确认 remote 的 A 记录指向 192.0.2.10。执行 `bash connect/deploy/remote/push.sh` 安装独立站点和证书。使用 `--stage` 仅暂存，随后按输出运行安装脚本。
3. 在 app 目录执行 `node scripts/remote-portal.mjs enable` 校验 HTTPS、组主及网页版本。确认空闲后执行 `node codex-remote/service.mjs update`。检查新域名 /healthz 返回 `{"status":"ok"}`，在已认证的本机后台核对组主在线状态，再用新设备验证配对。
4. 回退时执行 `node scripts/remote-portal.mjs disable` 并在空闲时再次更新后台。无需删除配对或修改 FRP。
