# SSH 与内置伪终端

## 问题与调用链

运维桌面需要交互登录远端，不打开外部终端、不把密码拼进命令。SSH 负责协议、认证和加密，应用负责生命周期与展示。

`SshPanel -> operations_ssh_connect -> OpenSSH / PTY -> terminal_snapshot -> xterm`

输入经 terminal_write 写入 PTY；Ctrl+C 是字节 0x03，与关闭 SSH 进程不同。尺寸通过 terminal_resize 通知 PTY。线程 wait 回收子进程，终端读线程保存输出快照。

## 设计原因

1. 使用参数数组，主机名不能变成 shell 指令或 SSH 选项。
2. StrictHostKeyChecking=yes 保留远端身份验证，未知指纹失败，不能为了连通而关闭验证。
3. 直接模式 -F none 避免隐式执行代理命令；代价是不支持 Host 别名和跳板机，后续必须显式建模。
4. 私钥仅传文件引用，交互密码不保存。远端输出仍可能包含用户主动打印的敏感信息，不应自动上传。
5. 进程运行不等于登录成功，断开 SSH 也不等于停止远端服务。

## 源码入口

- app/src-tauri/src/operations/ssh.rs：参数校验、启动及测试。
- app/src-tauri/src/builtins/terminal.rs：共享 PTY 会话。
- app/src/operations/SshPanel.tsx：表单、输入与断开。

## 验证与练习

4 项 SSH 测试覆盖注入拒绝、严格校验、文件引用和本机 OpenSSH 参数解析。ssh -G 只解析配置，不证明远端登录成功。

准备专用测试主机后，练习未知指纹拒绝、可信指纹登录、错误密码、sleep 后 Ctrl+C、断开后检查远端后台进程。不要在生产服务上验证中断行为。

连接收藏、凭据引用、指纹界面、SFTP 和原生验收尚未完成。目前使用完整快照轮询取增量，长时间大量输出的传输优化仍待完善。
