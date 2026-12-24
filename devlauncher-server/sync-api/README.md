# Sync API 快照同步

服务保存各同步密钥对应的桌面配置、速记、项目任务和可选的 TOTP 数据。每次上传新增一行快照，数据库和备份可能包含 TOTP 原始密钥。使用受限的 PostgreSQL 账号、受保护的备份及 HTTPS 网关。单次上传上限为 2 MiB。

## 配置

容器使用 Node.js 24 和 npm 锁定的 `pg` 依赖。仅向运行中的容器传入 `DATABASE_URL`，指向私有 PostgreSQL 实例，例如 `postgresql://USER:PASSWORD@postgres:5432/DBNAME`。替换示例值并对含特殊字符的用户名和密码做 URL 编码。容器默认监听内部 TCP 8787，`GET /healthz` 表示 HTTP 服务已启动。

服务启动时在事务内运行 `schema.sql`，用 PostgreSQL 事务锁串行执行迁移。若数据库账号分权，可先用有建表权限的账号运行 `npm run migrate`，随后用普通运行账号设置 `SYNC_API_AUTO_MIGRATE=0` 启动。即使关闭自动迁移，服务仍会检查必需字段。

## 网关与密钥

`POST /api/sync/keys` 允许创建新密钥，无需旧密钥。建议仅允许管理员在内部调用。在服务器项目根目录运行以下命令可以生成一个新密钥，返回的 `syncKey` 只显示一次，需妥善保存到客户端。

```sh
./deploy.sh compose exec sync-api node -e 'fetch("http://127.0.0.1:8787/api/sync/keys",{method:"POST",headers:{"content-type":"application/json"},body:"{}"}).then(r=>r.text()).then(console.log)'
```

以下 Nginx 配置放入 HTTPS 站点，保留 Bearer 认证头和原路径。若需要用桌面端“生成密钥”，应在受信网络中单独授权该接口。只需填写已有密钥的客户端可直接使用下列配置。

```nginx
location ~ ^/api/sync/(status|snapshots|snapshots/latest)$ {
    client_max_body_size 2m;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_pass http://sync-api:8787;
}
location ~ ^/api/sync/ { return 404; }
```

状态和上传回执只返回 TOTP 数量。经过认证的最新快照下载包含原始列表。省略 `totpTokens` 或传入 `null` 时沿用同一密钥的上次列表，传入 `[]` 时新快照使用空列表。历史快照仍保留。

## 独立构建与测试

在本目录运行。使用 `npm start` 前应通过环境传入 `DATABASE_URL`。本机开发可设置 `SYNC_API_HOST=127.0.0.1` 和 `SYNC_API_PORT=8787`。

```sh
npm ci
npm test
npm run test:restore
docker build -t devlauncher-sync-api .
```

恢复测试还需要 Python 3 和 `pg_config` 可定位的 PostgreSQL 服务器工具，使用普通系统账号执行。测试在私有 Unix 套接字上启动临时数据库，在本机回环端口启动 API，验证旧表升级、重复迁移和 HTTP 快照恢复，结束时自动清理。测试无需桌面项目或外部数据库。
