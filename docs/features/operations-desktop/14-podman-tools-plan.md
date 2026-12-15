# Podman 工具增量

## 范围

接入本机 Podman CLI 及已配置的 Podman system connection，明确选择执行主机。支持容器列表、状态、基础详情、最近日志和启动/停止/重启。不是 SSH/SFTP 通用主机模块的替代，后者继续保留。

## 约束

- 结构化参数执行，不拼接 shell，不读取私钥正文，不自动添加主机信任。
- 显式本地目标使用 remote=false；远程/Podman machine 使用命名 connection。拒绝把默认连接隐含标为本机。
- 状态列表解析 JSON。变更只接受完整容器 ID，启动前再次检查容器存在；每次写操作显示目标连接和容器并确认。
- stdout/stderr 同时消费，限制内存；进程结束及管道关闭共同受超时约束。超时不能宣称远端回滚。
- 不自动安装 Podman、创建机器、拉取镜像或启动真实用户容器。

## 实施与验证

- [x] 有界 CLI 执行器及退出/超时/输出限制测试。
- [x] 连接列表、容器列表、详情、日志和操作适配器。
- [x] 工具窗口、连接选择、筛选、刷新、明确写操作确认。
- [x] 格式解析、参数拒绝、命令契约测试与前端构建。
- [ ] 真实 Podman 引擎读写联调。

参考：[Podman ps](https://docs.podman.io/en/latest/markdown/podman-ps.1.html)、[connection list](https://docs.podman.io/en/latest/markdown/podman-system-connection-list.1.html)、[logs](https://docs.podman.io/en/latest/markdown/podman-logs.1.html)。

## 验证记录

- 4 项 Podman 测试：JSON 结构解析、连接地址变化拒绝、完整 ID 和操作白名单、严格可执行测试替身验证连接/列表/停止参数契约。
- 2 项进程测试：stdout/stderr 同时消费与截断、非零退出、真实 sleep 进程超时回收。
- 155 项前端回归通过，TypeScript 与 Vite 构建通过（现有大包警告保留）。
- 浏览器验证顶栏入口、目标未选择状态、预览不调用真实引擎、1280x720 弹框布局。
- `command -v podman` 未检测到 CLI；没有安装 Podman、创建虚拟机、拉取镜像或调用任何真实生产容器。测试替身不等价于真实引擎验收。
- 当前日志为最近 200 行有限快照，非持续流；每个输出流最多保留 1 MB。详情只返回白名单字段，不返回环境变量。
- 下一步：确认测试环境，执行真实连接、状态变化、日志及超时恢复验收；继续通用 SSH/SFTP、PostgreSQL 和 RabbitMQ。
