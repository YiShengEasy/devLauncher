# 本机 Docker 与 MySQL 地址连接

## 需求与范围

- 运维桌面优先使用本机 Docker 引擎，展示容器状态、详情、最近日志并允许确认后启停或重启。
- 数据库优先使用 MySQL，可扫描本机 Docker 中已映射 3306/tcp 的 MySQL 容器，也可手动添加主机地址、端口、库名和用户。
- 连接列表保存非密码字段，密码单独保存在系统钥匙串；再次选择连接时无需重新输入。Podman 和 PostgreSQL 保留在可选工具中。
- 不读取、改写或重启用户已有的数据库容器作为验证。

## 实现与约束

- Docker 命令显式绑定本机 socket，不继承 Docker 当前远端 context；目标容器用完整 ID 再次核对。
- MySQL 使用本机 `mysql` CLI 连接 TCP；本机环回可关闭 TLS，其他地址强制 `VERIFY_IDENTITY` 并要求 CA 证书。
- 密码保存在系统钥匙串，连接配置保存在应用数据目录 `operations-mysql.json`，不含密码。运行查询时密码只写入权限 0600 的临时 option file，CLI 退出后自动删除。
- 已保存连接会按连接 ID 从钥匙串读取密码；删除连接时同步删除密码。旧版连接需输入密码并保存一次。无密码会给出明确提示，认证错误 1045 提示检查 Docker 网关来源地址授权。
- 查询经 MySQL 方言解析，仅接受单条 SELECT/WITH，在 READ ONLY 事务内执行，限制 15 秒、200 行、2 MB 输出和 1024 字符单元格。
- SQL 函数与权限由数据库端最终裁决，生产库应使用专门的只读账号；前端限制不能替代数据库授权。
- MySQL CLI 需安装并可由应用找到；尚未实现 MySQL 备份恢复、持续会话和 GUI 内写操作。

## 验证与后续

- [x] Docker NDJSON 解析、远端目标拒绝、MySQL SQL 白名单、XML 结果和连接配置测试。
- [x] 独立临时 Docker MySQL 8.4 容器：真实连接、SELECT、NULL、写操作拒绝；测试结束自动删除。
- [x] 空密码在调用 MySQL CLI 前拒绝，避免显示难以理解的 `using password: NO` 认证错误。
- [x] 前端 TypeScript 与构建。
- [ ] 在打包版原生窗口实测 Docker 日志、启停、MySQL 地址保存及查询。
- [ ] Windows Docker named pipe 和 MySQL CLI 路径验证。
- [ ] MySQL 备份恢复设计与实现，增加恢复前备份和明确的生产环境确认。
