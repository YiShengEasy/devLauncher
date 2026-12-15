# RabbitMQ 工具实施与验收

## 已实现

- 运维桌面顶部打开队列面板，输入管理接口根地址、虚拟主机及临时账号密码。
- 读取集群概况、分页队列列表和消费者，显示队列状态、消息总数、待消费、未确认及消费者数量。
- 对单个队列最多查看 5 条消息，每条显示前 4 KB；通过管理 API 的 `ack_requeue_true` 重新入队。操作前明确提示可能改变消息顺序。
- 远程管理接口要求 HTTPS，显式环回 IP 可用 HTTP；禁用代理和重定向，8 秒超时、响应最多 2 MB。密码不保存到桌面配置。

## 验证与后续

- `cargo test --lib operations::rabbitmq:: --no-default-features`：3 项通过，包括模拟本地 HTTP 接口的路径、Basic 认证及响应解析。
- `npm run build`：前端通过。尚无真实 RabbitMQ 实例联调；生产消息查看、原生窗口点击和 Windows 均待验收。
- 尚未实现消息发布、清空队列、删除队列或自动告警。这些操作需要明确目标、权限范围及确认记录。

参考：[RabbitMQ Management HTTP API](https://www.rabbitmq.com/docs/http-api-reference)、[Management Plugin](https://www.rabbitmq.com/docs/management)。
