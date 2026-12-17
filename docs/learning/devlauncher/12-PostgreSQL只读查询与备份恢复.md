# PostgreSQL 只读查询与备份恢复

## 解决的问题

运维桌面需要查看库表和有限查询结果，同时避免误执行写入。备份与恢复应保留恢复前状态。

## 设计原因与执行链路

界面 `app/src/operations/PostgresPanel.tsx` 调用 `operations_pg_*`。后端 `app/src-tauri/src/operations/postgres.rs` 用 tokio-postgres 建立内存连接，SQL 解析后只执行单条查询，使用只读事务、服务端超时和结果大小限制。连接断开时后台连接任务中止。

`app/src-tauri/src/operations/postgres/backup.rs` 调用 pg_dump/pg_restore。备份先写临时文件，成功后才发布为 `.dump`；恢复先校验摘要与归档，再备份当前数据库，最后在单事务中清理和恢复归档内容。测试不使用业务数据库。

## 验证与练习

隔离 PostgreSQL 17 测试验证了认证、只读拒绝、超时、截断和备份恢复。可以在临时测试库里尝试修改一行数据，再选旧备份恢复，观察恢复前快照数量和最终数据。

## 未完成

原生 UI、TLS 实例、Windows、外部数据库仍待验收；归档没有加密。数据库账号的权限限制仍是防止特殊函数副作用的最后一层边界。
