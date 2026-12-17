# 本机 Docker 与 MySQL CLI 接入

DevLauncher 运维桌面通过显式 `--host unix:///var/run/docker.sock` 绑定本机 Docker，避免用户当前 Docker context 指向远端时误操作别的引擎。容器操作只接收完整 ID，并在执行前重新读取列表确认目标。

MySQL 连接配置只保存地址、端口、库名、用户与 TLS 设置。密码使用权限 0600 的临时 option file 传给 `mysql` CLI，执行完自动删除。MySQL 8.4 默认的 `caching_sha2_password` 在本机非 TLS 连接下需 `--get-server-public-key`；远程连接不采用此降级方式，而是要求 CA 和主机名校验。

只读查询需要多层限制：先用 MySQL SQL 方言解析并拒绝多语句与非 SELECT，再在数据库 READ ONLY 事务里执行，最后限制时间和输出大小。CLI 的 XML 结果里 `&amp;` 等实体可能被解析器分成独立事件，漏处理会悄悄丢字符，因此测试必须覆盖转义字符、NULL 和真实容器返回值。

后续仍需原生窗口交互验收、Windows named pipe 验证和 MySQL 备份恢复。
