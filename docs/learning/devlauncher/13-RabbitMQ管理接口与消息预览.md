# RabbitMQ 管理接口与消息预览

## 解决的问题

运维时需要看到队列积压与消费者，而不是从日志猜测队列是否正常。

## 设计原因与执行链路

界面 `app/src/operations/RabbitPanel.tsx` 输入管理接口地址、虚拟主机与临时凭据。后端 `app/src-tauri/src/operations/rabbitmq.rs` 请求 RabbitMQ Management HTTP API，解析分页队列和消费者字段。只显示必要字段，限制响应体大小、请求时间并禁止重定向。

消息预览调用 `POST /api/queues/{vhost}/{name}/get`，指定 `ack_requeue_true`。虽然消息重新入队，这仍是会影响队列状态的操作，尤其可能改变顺序，所以 UI 先确认并限制数量与显示长度。

## 验证与练习

本地模拟接口验证了请求路径、Basic 认证和队列解析。后续可在专用测试 RabbitMQ 创建 3 条消息和 1 个消费者，比较预览前后的消息数、重新投递标记与顺序。

## 未完成

真实 RabbitMQ、原生 UI、Windows、消息发布与清空还未验收或实现。不要把模拟接口测试写成真实队列联调。
