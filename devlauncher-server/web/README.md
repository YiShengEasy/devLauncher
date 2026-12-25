# 手机远程办公

手机首页位于 `/`，桌面查看器位于 `/desktop/`。构建结果由 Go 服务通过 HTTPS 提供，`/runtime-config.js` 根据部署地址和 TURN 模式生成。管理页面位于 [connect/admin](../connect/admin)。

本地验证使用 Node.js 24，依次运行 `npm ci`、`npm test`、`npm run build`。完整部署见[安装指南](../README.md)。
