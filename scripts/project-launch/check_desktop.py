"""Read-only preflight of all local launch plans bound to the project workbench."""
import argparse
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
from types import SimpleNamespace

import launch

DESKTOP = Path.home() / "Library/Application Support/com.yisheng.app/operations.json"
INI_HELPER = "bc625c2e0e73ec95b50fc5a8fad6442918ac1b4418c6b692d84ef6e83f76d0df"


def desktop_tools(service):
    # Match the desktop adapter against the original argv, before substitution.
    args = service["command"]
    if not service.get("before") and len(args) == 4 and args[:2] == ["python3", "-I"] and args[3] == "{config}":
        helper = service["cwd"] / args[2]
        if (helper.is_file() and helper.stat().st_size <= 8192
                and hashlib.sha256(helper.read_bytes()).hexdigest() == INI_HELPER):
            yield "go"
            return
    for index, command in enumerate(service["commands"]):
        # The build step can generate subsequent executables.
        if index == 0 or "/" not in command[0]:
            yield command[0]


def check_plan(project, plan):
    target = plan["target"]
    catalog = Path(target["catalog"]).expanduser().resolve(strict=True)
    launch.require(catalog.name == "profiles.local.json" and catalog.stat().st_size <= 1024 * 1024,
                   "请重新选择启动清单")
    data = json.loads(catalog.read_text(encoding="utf-8"))["projects"][target["profile"]]
    name = target["plan"]
    digest = launch.plan_digest(data, name)
    launch.require(digest == target["digest"], "清单已变化，请在工作台重新导入方案")
    args = SimpleNamespace(plan=name, digest=digest, config=target.get("config"), reuse=False)
    # resolve() ignores an inherited config override for a named desktop plan.
    variable = data["plans"][name].get("config", {}).get("env")
    inherited = os.environ.get(variable) if variable else None
    try:
        _, _, _, services = launch.resolve(data, args)
    finally:
        if inherited is not None:
            os.environ[variable] = inherited

    expected = Counter()
    search_path = "/opt/homebrew/bin:/usr/local/bin:" + os.environ.get("PATH", "")
    for index, service in enumerate(services, start=1):
        cwd = service["cwd"]
        for tool in desktop_tools(service):
            executable = str(cwd / tool) if "/" in tool else tool
            launch.require(tool and shutil.which(executable, path=search_path),
                           f"第 {index} 个服务缺少可执行的启动工具或脚本")
        for port in service["ports"]:
            expected[(f"local-{index}", cwd, port)] += 1

    actual = Counter()
    for service in project.get("services", []):
        binding = service.get("launch")
        if binding and binding["planId"] == plan["id"]:
            directory = Path(binding["worktree"]).expanduser().resolve(strict=True)
            actual[(binding["stepId"], directory, service["port"])] += 1
    launch.require(actual == expected, "服务目录或端口绑定不一致，请在工作台重新导入方案")
    return sorted(port for _, _, port in expected)


def audit(desktop):
    passed = total = 0
    ports = set()
    for project in desktop["projects"]:
        for plan in project.get("launchPlans", []):
            if plan.get("target", {}).get("type") != "local":
                continue
            total += 1
            label = f'{project["name"]} · {plan["name"]}'
            try:
                checked = check_plan(project, plan)
            except (OSError, RuntimeError, KeyError, TypeError, AttributeError):
                print(f"失败  {label}  请核对方案、文件和工作目录")
            except ValueError as exc:
                print(f"失败  {label}  {exc}")
            else:
                passed += 1
                ports.update(checked)
                print(f"通过  {label}  TCP {', '.join(map(str, checked))}")
    print(f"本机方案静态检查 {passed}/{total}  ·  {len(ports)} 个独立端口")
    return total > 0 and passed == total


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="只读核对工作台本机方案，不执行启动命令")
    parser.add_argument("--desktop", type=Path, default=DESKTOP, help="工作台 operations.json 路径")
    args = parser.parse_args()
    try:
        result = audit(json.loads(args.desktop.expanduser().read_text(encoding="utf-8")))
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        sys.exit("无法读取工作台项目，请核对 --desktop 文件")
    sys.exit(0 if result else 1)
