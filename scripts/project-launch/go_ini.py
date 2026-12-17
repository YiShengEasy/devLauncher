"""Start a Go main package that reads custom/app.ini relative to its working directory."""

import argparse
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile


def run(config, clear_prefix):
    root = Path.cwd()
    source = Path(config).resolve(strict=True)
    if not (source.is_relative_to(root) and source.is_file() and source.suffix.lower() == ".ini"):
        raise ValueError("请选择项目内的 INI 文件")
    if not (root / "go.mod").is_file() or not any(root.glob("*.go")):
        raise ValueError("请在包含 Go 主程序的模块根目录启动")
    if clear_prefix == "":
        raise ValueError("需要清除的环境变量前缀不能为空")

    # Keep the process inside its worktree so the launcher can identify its listener.
    scratch = root / "tmp"
    scratch.mkdir(mode=0o700, exist_ok=True)
    if scratch.is_symlink() or not scratch.is_dir():
        raise ValueError("项目 tmp 目录无效")
    with tempfile.TemporaryDirectory(dir=scratch, prefix="devlauncher-") as directory:
        work = Path(directory)
        binary = work / "server"
        mode = "-mod=vendor" if (root / "vendor").is_dir() else "-mod=readonly"
        subprocess.run(["go", "build", mode, "-o", str(binary), "."], check=True)

        # Link the selected INI only in the temporary runtime directory.
        (work / "custom").mkdir()
        (work / "custom/app.ini").symlink_to(source)
        for name in ("static", "views", "logs", "output"):
            if (root / name).is_dir():
                (work / name).symlink_to(root / name, target_is_directory=True)
        if not (work / "custom/app.ini").is_file():
            raise ValueError("启动配置已变更，请重新核对")
        env = os.environ.copy()
        if clear_prefix:
            env = {key: value for key, value in env.items() if not key.startswith(clear_prefix)}
        env["PWD"] = str(work)
        subprocess.run([str(binary)], cwd=work, env=env, check=True)


def interrupted(signum, _frame):
    # launch.py signals the entire process group. Unwind the temporary directory.
    raise SystemExit(128 + signum)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("config", help="项目内的 INI 文件")
    parser.add_argument("--clear-env-prefix", help="启动服务时清除带此前缀的环境变量")
    args = parser.parse_args()
    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, interrupted)
    try:
        run(args.config, args.clear_env_prefix)
    except subprocess.CalledProcessError as exc:
        sys.exit(exc.returncode if exc.returncode > 0 else 128 - exc.returncode)
    except (OSError, ValueError) as exc:
        sys.exit(f"Go 服务启动失败：{exc}")
