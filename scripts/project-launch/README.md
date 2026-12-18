# 本机项目启动器

## 一次核对所有本机方案

在 DevLauncher 仓库根目录运行 `python3 -B scripts/project-launch/check_desktop.py`。默认读取 macOS 工作台，另可用 `--desktop /path/to/operations.json` 指定副本。

检查逐一比对清单版本、方案摘要、配置文件、工作目录、必要文件、启动工具以及服务端口绑定。检查期间不会执行项目命令，也不会输出命令参数和配置内容。输出的端口来自启动方案，实际监听进程和健康状态在工作台「服务」中查看。某个方案失败后其余方案仍会继续检查。

## 本地和 SL 联调

在项目工作台选中方案，展开「配置来源」查看各服务的检查结果。缺少文件或工具时，按提示修复后点「重查依赖」。启动或重启时，程序复查需要实际启动的服务。可复用的健康服务保留原进程。

若本机清单包含 `iotda` 和 `iotdm` 两个试点及其 `local`、`sl` 方案，可从仓库根目录运行 `python3 -B scripts/project-launch/verify_pilots.py`。脚本使用本机已有的 Go 工具链、vendor、Node.js 和前端依赖。请使用可信的本地项目目录和 Vite 配置。

每套方案用项目自己的 Go 配置加载器读取指定文件并核对服务端口。临时 Vite 服务使用该项目的代理规则，将验证请求转发至回环地址上的短时探针。此项测试覆盖配置解析、页面和代理路径。业务数据库连接、消息队列和定时任务需要在对应业务环境另行验证。

## 在项目工作台使用

1. 在「项目工作台」点击「导入启动方案」。选择清单中的项目和方案，核对项目目录、每个服务的工作树、准备命令和端口。新设备可直接选择 `profiles.local.json`。工作台使用内置 Rust 启动器，清单里的自定义命令仍需其各自的运行环境。已识别的旧版 IoTDA INI 启动脚本由内置适配器执行，清单和项目原配置保持不变。
2. 选择「新建本地项目」或已有项目。支持切换文件的方案会显示「选择文件」，可用不同的名称分别保存 开发、测试等配置。固定读取的文件由项目原入口处理。环境标签用于筛选项目。
3. 导入到已有项目时保留原默认值，本次导入的方案只选为下次启动。保存后先核对「配置来源」。项目目录与清单根目录一致且配置文件可用时，点击「查看配置」会直接打开脱敏预览。回到服务页可点「准备环境」。想长期使用该方案，可在「项目配置」修改默认启动方案。
4. 服务检查按当前运行方案显示。清单带来的服务和显式勾选的外部依赖参与检查。其他入口的旧检查仍保留在原方案中。发生端口冲突时先查所属目录。外部复用会显示配置未核实，停止时保留该进程。
5. 失败时可「复制给 Codex」获取运行编号和结构化故障信息。使用已配置的 DevLauncher Automation 插件查询 `devlauncher_get_run_diagnostics`。修复后「按原方案复验」会核对启动版本与工作树，保留同一次环境下仍健康的服务，只补启动缺失的服务。若命令或配置绑定已变更，重新核对后使用「准备环境」。

清单中的命令具有本机执行权限，请只导入可信清单。文件路径和启动参数可在本机界面查看。把密码和令牌保存在项目原有的私密配置或凭据管理器中。清单比对按项目根目录和所选方案进行，配置文件内容的修改不触发重新导入。修改配置文件后可用「重启当前」重新加载。

## 切换启动方案

在项目页选择启动方案，核对「配置来源」后点击「准备环境」。服务运行时，选择器显示「下次启动」。先停止当前服务，再准备所选环境。「重启当前」沿用原方案。

## 使用固定 INI 路径的 Go 服务

对于从当前目录读取 `custom/app.ini` 的 Go 主程序，可使用 `go_ini.py`。将脚本复制到服务的模块根目录，在启动方案中配置 `config.file` 并将服务的 `command` 设为 `["python3", "-I", "go_ini.py", "{config}"]`。需要切换配置时，设定 `config.selectable` 为 `true`，并将 `config.extensions` 设为 `[".ini"]`。

脚本在模块根目录构建主程序。有 `vendor` 目录时使用该目录，否则使用 Go 模块只读模式。服务从工作树下的临时目录启动，临时目录中的 `custom/app.ini` 链接到选定的配置，原配置保持不变。已有的 `static`、`views`、`logs` 和 `output` 目录也会按原名链接。退出后脚本清理临时目录。

默认继承环境变量。若服务会用环境变量覆盖 INI，可在命令末尾追加 `"--clear-env-prefix", "DEMO_"`，仅在启动服务时移除带该前缀的变量。

## 独立 Python 命令行工具

在 macOS 使用 Python 3.10 以上版本及系统自带的 `/usr/sbin/lsof`。从 DevLauncher 仓库根目录执行。省略项目名列出项目，指定项目后默认只检查目录、文件和方案，打印执行预览。加上 `--start` 才会执行启动命令。

```bash
python3 scripts/project-launch/launch.py
python3 scripts/project-launch/launch.py demo --plan local
python3 scripts/project-launch/launch.py demo --plan local --start
python3 scripts/project-launch/launch.py demo --plan local --verify
```

启动后保持前台运行。按 Ctrl+C 会清理本次创建的进程组。预检、构建或启动失败也会回收本次启动的服务。子命令应保持前台运行，自行脱离进程组的守护进程无法由此脚本回收。子进程直接输出到当前终端。

## 方案

在脚本旁使用本机的 `profiles.local.json`。该文件已被此目录的 Git 忽略规则排除。以下是一个可供新设备参考的结构。

```json
{
  "projects": {
    "demo": {
      "root": "~/work/demo",
      "plans": {
        "local": {
          "note": "后端读取项目内的 YAML，前端使用开发脚本",
          "config": {"file": "etc/local.yaml", "selectable": true, "extensions": [".yaml", ".yml"]},
          "services": [
            {
              "name": "API",
              "command": ["./server", "-f", "{config}"],
              "port": 8090,
              "health": {"path": "/health", "expect": {"ok": true}}
            },
            {
              "name": "Web",
              "cwd": "front",
              "command": ["npm", "run", "dev", "--", "--port", "5173", "--strictPort"],
              "port": 5173
            }
          ]
        }
      }
    }
  }
}
```

- 方案名称仅在项目内匹配。多方案项目可用 `default` 指定默认名称。未定义默认名称时需要显式选择，未知方案会报错。
- 清单是可信的本机可执行配置。命令按参数列表传递。用 `before` 提供顺序执行的准备命令列表，每条都应执行完成后退出。每个服务可用 `requires` 声明相对其工作目录的必要文件。准备与就绪默认时限分别为 180、120 秒，可用 `buildTimeout` 和 `timeout` 调整。
- 文件由程序固定读取时只声明 `config.file`。允许切换时设置 `selectable`，在参数列表中用独立的 `{config}`，或设置 `config.env` 和相应服务的 `passConfig`。可用 `--config` 指定相对于项目根的文件。环境变量模式会继承指定变量，显式参数优先。默认路径如需通过环境变量注入，另设 `config.passDefault`。
- 本机清单可用 `identity` 保存工作目录的设备号与 inode。位置变更时先核对仓库，再更新目录和标识。可在目标目录运行 `python3 -c 'import os; d=os.stat("."); print([d.st_dev,d.st_ino])'`。这个标识不能检测同一目录内的分支或内容变化。
- `port` 适合单服务，一条脚本管理多个端口时可用 `ports`。启动后检查端口的监听进程是否属于新建进程组。HTTP 检查对第一个端口要求状态码 200 并匹配 `expect` 中的 JSON 字段。
- 默认遇到占用就停止尝试。仅在方案声明 `reuse`、单端口和 HTTP 检查时可加 `--reuse`。它核对工作目录及 HTTP 结果，无法证明原进程使用的配置版本。显式指定其他配置时禁止复用。复用的服务仍由原启动方管理。
- 工作台用 `--service` 按从 1 开始的编号独立托管服务。每个启动步骤后再执行 `--verify` 核对全部端口、目录和 HTTP 响应。桌面方案隔离登录 Shell 中同名的配置路径变量。

## 验证

```bash
python3 scripts/project-launch/test_launch.py -v
cargo build --manifest-path app/src-tauri/Cargo.toml --locked --bin devlauncherctl --example operations_smoke
app/src-tauri/target/debug/examples/operations_smoke
```

测试复制启动器到临时目录，自建清单和本机模拟服务，检查预览、配置传递、端口占用、复用、顺序启动和退出清理。
