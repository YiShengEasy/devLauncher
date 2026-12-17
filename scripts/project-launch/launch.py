#!/usr/bin/env python3
"""Preview local launch plans. Only --start creates processes. macOS / Python 3.10+."""

import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import time


CATALOG = Path(__file__).resolve().with_name("profiles.local.json")
STOP = False


def request_stop(*_):
    global STOP
    STOP = True


def require(condition, message):
    if not condition:
        raise ValueError(message)


class ServiceExit(Exception):
    def __init__(self, name, code):
        super().__init__(f"{name} 已退出，退出码 {code}")
        # Preserve the real service's failure code in workflow diagnostics.
        # A premature clean exit must not be mistaken for readiness.
        self.status = code if 0 < code <= 255 else 128 - code if -127 <= code < 0 else 1


def resolve(project, args):
    plans = project["plans"]
    selected = args.plan if args.plan is not None else project.get("default")
    if selected is None and len(plans) == 1:
        selected = next(iter(plans))
    require(selected in plans, "请选择项目已有的方案 --plan " + " / ".join(plans))
    plan = plans[selected]
    root = Path(project["root"]).expanduser().resolve(strict=True)
    # An explicit file is only valid for plans that actually pass it to a process.
    binding = plan.get("config", {})
    variable = binding.get("env")
    # A named desktop plan must not silently pick up an unrelated login-shell override.
    if variable and args.digest:
        os.environ.pop(variable, None)
    inherited = os.environ.get(variable) if variable else None
    explicit = args.config is not None or inherited is not None
    require(not explicit or binding.get("selectable"), "此入口不支持切换配置路径")
    source = args.config if args.config is not None else inherited
    source = source if explicit else binding.get("file")
    config = None
    if source is not None:
        config = (root / Path(source).expanduser()).resolve()
        require(config.is_file(), f"配置文件不存在：{config.name}")
        require(config.is_relative_to(root), "配置文件不在该项目目录内，请核对项目")
        if binding.get("extensions"):
            require(config.suffix.lower() in binding["extensions"], "配置文件类型与该入口不匹配")
    services, ports = [], set()
    used = False
    for index, item in enumerate(plan["services"], 1):
        s = dict(item)
        cwd = (root / Path(s.get("cwd", ".")).expanduser()).resolve(strict=True)
        require(cwd.is_dir(), f"{s['name']} 工作目录无效")
        if "identity" in s:
            stat = cwd.stat()
            require([stat.st_dev, stat.st_ino] == s["identity"],
                    f"{s['name']} 目录标识已变更，请检查工作树后重新绑定")
        # A healthy reused service only needs its runtime verification. Its
        # build dependencies must not prevent another service from starting.
        if not getattr(args, "verify", False) and getattr(args, "service", None) in (None, index):
            for path in s.get("requires", []):
                require((cwd / path).exists(), f"{s['name']} 缺少 {path}")
        s["cwd"] = cwd
        s["ports"] = s.get("ports", [s.get("port")])
        for port in s["ports"]:
            require(isinstance(port, int) and 0 < port < 65536 and port not in ports,
                    f"无效或重复的端口 {port}")
            ports.add(port)
        require(s["ports"], "请配置服务检查端口")
        require(not s.get("reuse") or (s.get("health") and len(s["ports"]) == 1),
                "复用需要单端口和服务身份检查")
        s["reuse"] = bool(s.get("reuse")) and args.reuse and not explicit
        s["env"] = {}
        if variable and s.get("passConfig") and config and (explicit or binding.get("passDefault")):
            used = True
            s["env"][variable] = str(config)
        for cmd in [*s.get("before", []), s["command"]]:
            require(isinstance(cmd, list) and cmd and all(isinstance(a, str) for a in cmd),
                    "每条命令必须是非空参数列表")
            if "{config}" in cmd:
                require(config, "启动命令需要明确的配置文件")
                used = True
        s["commands"] = [[str(config) if arg == "{config}" else arg for arg in cmd]
                         for cmd in [*s.get("before", []), s["command"]]]
        services.append(s)
    require(services, "启动方案中没有服务")
    require(not explicit or used, "该配置没有传给任何启动步骤")
    require(not args.reuse or any(s["reuse"] for s in services),
            "当前方案或指定配置无法复用，请去掉 --reuse")
    return selected, plan, config, services


def lsof(*args):
    result = subprocess.run(["/usr/sbin/lsof", "-nP", *args], capture_output=True,
                            text=True, timeout=3)
    if result.returncode == 1 and not result.stderr.strip() and not result.stdout:
        return []
    require(result.returncode == 0, "无法检查监听进程，请先确认系统权限")
    return result.stdout.splitlines()


def listeners(port):
    return {int(line[1:]) for line in lsof(f"-iTCP:{port}", "-sTCP:LISTEN", "-Fp")
            if line.startswith("p")}


def reachable(port):
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.35):
            return True
    except OSError:
        return False


def healthy(s):
    check = s.get("health")
    if not check:
        return True
    conn = http.client.HTTPConnection("127.0.0.1", s["ports"][0], timeout=1)
    try:
        conn.request("GET", check["path"])
        response = conn.getresponse()
        if response.status != 200:
            return False
        body = response.read(4097)
        if len(body) > 4096:
            return False
        data = json.loads(body)
        return isinstance(data, dict) and all(
            key in data and type(data[key]) is type(value) and data[key] == value
            for key, value in check["expect"].items())
    except (OSError, ValueError, http.client.HTTPException):
        return False
    finally:
        conn.close()


def reusable(s, pids):
    if not s["reuse"] or not pids:
        return False
    for pid in pids:
        paths = [Path(line[1:]) for line in lsof("-a", "-p", str(pid), "-d", "cwd", "-Fn")
                 if line.startswith("n")]
        if paths != [s["cwd"]]:
            return False
    return healthy(s) and listeners(s["ports"][0]) == pids


def verify(s):
    deadline = time.monotonic() + min(120, s.get("timeout", 120))
    while True:
        if all(reachable(port) for port in s["ports"]):
            for port in s["ports"]:
                pids = listeners(port)
                require(pids, f"端口 {port} 未找到监听进程")
                for pid in pids:
                    paths = [Path(line[1:]).resolve() for line in
                             lsof("-a", "-p", str(pid), "-d", "cwd", "-Fn") if line.startswith("n")]
                    require(len(paths) == 1 and paths[0].is_relative_to(s["cwd"]),
                            f"端口 {port} 不属于此工作目录")
                require(listeners(port) == pids, f"端口 {port} 的监听进程发生变化")
            if healthy(s):
                print(s["name"], "工作目录和服务检查通过")
                return
        require(time.monotonic() < deadline, f"{s['name']} 服务检查未通过")
        time.sleep(0.25)


def plan_digest(project, name):
    data = json.dumps([project["root"], name, project["plans"][name]],
                      ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    return hashlib.sha256(data.encode("utf-8")).hexdigest()


def preflight(s):
    for port in s["ports"]:
        pids = listeners(port)
        if pids or reachable(port):
            if reusable(s, pids):
                return True
            raise ValueError(f"{s['name']} 端口 {port} 被占用，无法确认可复用，已保留原进程")
    return False


def terminate(children):
    # Only signal groups created by this invocation, never an owner discovered via a port.
    def send(child, sig):
        try:
            os.killpg(child.pid, sig)
            return True
        except ProcessLookupError:
            return False
    for child in reversed(children):
        send(child, signal.SIGTERM)
    until = time.monotonic() + 2
    while time.monotonic() < until:
        for child in children:
            child.poll()
        if not any(send(child, 0) for child in children):
            break
        time.sleep(0.05)
    for child in children:
        send(child, signal.SIGKILL)
        child.wait(timeout=2)


def run(services):
    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, request_stop)
    children = {}

    def check_running():
        if STOP:
            raise KeyboardInterrupt
        for child, name in children.items():
            code = child.poll()
            if code is not None:
                raise ServiceExit(name, code)

    def spawn(s, cmd):
        check_running()
        child = subprocess.Popen(cmd, cwd=s["cwd"], env={**os.environ, **s["env"]},
                                 start_new_session=True, stdin=subprocess.DEVNULL)
        children[child] = s["name"]
        return child

    # Reserve no ports and start nothing until all services have passed the first check.
    for s in services:
        if not preflight(s):
            for cmd in s["commands"]:
                if s.get("before") and "/" in cmd[0]:
                    continue  # A build step can generate this executable.
                exe = str(s["cwd"] / cmd[0]) if "/" in cmd[0] else cmd[0]
                require(shutil.which(exe), f"找不到可执行文件 {cmd[0]}")
    try:
        for s in services:
            check_running()
            if preflight(s):
                print(f"复用 {s['name']}，配置版本未核实，原进程继续由原启动方管理", flush=True)
                continue
            for cmd in s["commands"][:-1]:
                child = spawn(s, cmd)
                deadline = time.monotonic() + s.get("buildTimeout", 180)
                while child.poll() is None:
                    if STOP:
                        raise KeyboardInterrupt
                    require(time.monotonic() < deadline, f"{s['name']} 准备步骤超时")
                    time.sleep(0.1)
                if child.returncode:
                    raise ServiceExit(f"{s['name']} 准备步骤", child.returncode)
                del children[child]
            if s["commands"][:-1]:
                require(not any(listeners(p) or reachable(p) for p in s["ports"]),
                        f"{s['name']} 准备期间端口被占用，已取消启动")
            child = spawn(s, s["commands"][-1])
            deadline = time.monotonic() + s.get("timeout", 120)
            while True:
                check_running()
                ready = all(reachable(p) for p in s["ports"])
                if ready:
                    for port in s["ports"]:
                        pids = listeners(port)
                        require(pids and all(os.getpgid(pid) == child.pid for pid in pids),
                                f"端口 {port} 的监听进程不属于本次启动")
                    if healthy(s):
                        break
                require(time.monotonic() < deadline, f"{s['name']} 就绪检查超时")
                time.sleep(0.2)
            print(s["name"], "HTTP 检查通过" if s.get("health") else "TCP 端口可达", flush=True)
        if children:
            print("保持前台运行，按 Ctrl+C 停止本次启动的服务", flush=True)
        while children:
            check_running()
            time.sleep(0.25)
    finally:
        terminate(list(children))


def main():
    parser = argparse.ArgumentParser(allow_abbrev=False,
                                     description="本机项目启动预览。需显式指定 --start 才执行。")
    parser.add_argument("project", nargs="?")
    parser.add_argument("--plan", help="项目内的方案名称")
    parser.add_argument("--config", help="支持切换时，传入项目内的配置文件路径")
    parser.add_argument("--start", action="store_true", help="按顺序启动并保持前台运行")
    parser.add_argument("--service", type=int, help="独立管理第几个服务，从 1 开始")
    parser.add_argument("--verify", action="store_true", help="只检查已启动的服务和监听进程归属")
    parser.add_argument("--digest", help=argparse.SUPPRESS)
    parser.add_argument("--reuse", action="store_true",
                        help="允许按工作目录和 HTTP 检查复用已有服务，无法核实原进程的配置版本")
    args = parser.parse_args()
    if not CATALOG.is_file():
        parser.error("缺少 profiles.local.json，请先创建本机项目清单")
    projects = json.loads(CATALOG.read_text(encoding="utf-8"))["projects"]
    if not args.project:
        if args.start or args.reuse or args.plan is not None or args.config is not None or args.verify or args.service is not None or args.digest:
            parser.error("请指定项目名称")
        for name, project in projects.items():
            print(name, " / ".join(project["plans"]))
        return
    require(args.project in projects, "找不到指定项目。省略参数可查看列表")
    project = projects[args.project]
    require(not args.verify or not (args.start or args.reuse), "检查不能与启动或复用同时使用")
    if args.digest is not None:
        require(args.plan in project["plans"] and args.digest == plan_digest(project, args.plan),
                "本机方案有变动，请在运维中心重新核对")
    selected, plan, config, services = resolve(project, args)
    if args.service is not None:
        require(1 <= args.service <= len(services), "无效的服务编号")
        services = [services[args.service - 1]]
    if args.verify:
        for service in services:
            verify(service)
        return
    if args.digest and args.start:
        run(services)
        return
    print("启动" if args.start else "仅预览", args.project, "·", selected)
    print(plan.get("note", ""))
    if config:
        print("配置路径", config)
    for s in services:
        print(f"\n{s['name']} · {s['cwd']}")
        for key in s["env"]:
            print(key, "已指定配置路径")
        for cmd in s["commands"]:
            print(" ", shlex.join(cmd))
        print("  TCP", *s["ports"], s.get("health", {}).get("path", ""),
              "允许按工作目录和接口复用" if s["reuse"] else "占用即停止尝试")
    sys.stdout.flush()
    if args.start:
        run(services)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(130)
    except ServiceExit as exc:
        print(f"启动器：{exc}", file=sys.stderr)
        sys.exit(exc.status)
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
        sys.exit(f"启动器：{exc}")
