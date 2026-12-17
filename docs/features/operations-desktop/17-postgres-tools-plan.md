# PostgreSQL 工具实施与验收

## 已实现

- 从运维桌面顶部打开数据库工具，连接时输入主机、端口、用户、数据库、密码和 TLS/CA。
- 浏览可访问数据库与信息架构中的表，点击表预览前 200 行；执行单条 SELECT/WITH 查询，展示列类型、NULL、耗时和截断提示。
- 使用 PostgreSQL 原生客户端创建本机 custom 格式备份，列出备份大小、时间与 SHA-256。
- 恢复前校验所选文件摘要、检查归档格式，并自动新建当前数据库备份；恢复使用单事务和错误即退出。界面明确显示目标并确认。

## 边界

- 远程连接必须开启 TLS 并校验证书/主机名；明文仅允许显式环回 IP。备份与恢复使用 libpq，TLS 场景需选择 CA 证书。
- SQL 使用 PostgreSQL 方言解析为单条查询，并在只读事务中执行。每次最多 200 行、64 列、每格 1024 字符、结果 2 MB；服务器语句超时 10 秒，外层 15 秒。连接断开会中止后台连接任务。
- 只读事务会拒绝普通 DML/DDL，但具有外部副作用的特殊函数仍应由数据库权限控制；生产建议使用受限只读账号。
- 备份文件保存在本机应用数据目录 `operations-pg-backups`；Unix 目录 0700、临时口令文件 0600。备份文件是压缩归档而非加密文件。数据库密码不写入运维桌面配置。
- 恢复使用 `--clean --if-exists --single-transaction --no-owner --no-privileges`，会替换归档内对象。自动备份失败则拒绝开始恢复；权限不足、扩展或版本不兼容仍可能失败。
- 本轮未实现任意 SQL 写入、跨服务器迁移、备份加密、自动清理或定时备份。

## 验证

- `cargo test --lib operations::postgres:: --no-default-features -- --include-ignored`：3 项通过。
- 集成测试启动仅监听随机 127.0.0.1 端口的临时 PostgreSQL 17，验证 SCRAM 认证、重复列、NULL、数组、截断、写入拒绝、语句超时、断开中止、备份、恢复及恢复前快照。测试退出时停止实例并清理临时目录。
- `npm run build`：前端通过。原生窗口完整点击、外部服务器、TLS 实例与 Windows 仍待验收。

参考：[PostgreSQL pg_dump](https://www.postgresql.org/docs/current/app-pgdump.html)、[pg_restore](https://www.postgresql.org/docs/current/app-pgrestore.html)、[只读事务](https://www.postgresql.org/docs/current/sql-set-transaction.html)。
