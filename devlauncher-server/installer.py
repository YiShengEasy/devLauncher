"""Install immutable per-build images and switch only after local preflight."""

import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import subprocess as sp
import sys
import time

SOURCE = Path(__file__).resolve().parent
PROJECT = "devlauncher-unified"


def run(*args, capture=False, **kwargs):
    if capture:
        return sp.check_output(args, text=True, **kwargs).strip()
    sp.run(args, check=True, **kwargs)


def compose(project, file, *args, **kwargs):
    return run("docker", "compose", "-p", project, "-f", file, *args, **kwargs)


def atomic(path, content, mode=0o600):
    tmp = path.with_suffix(".tmp-" + secrets.token_hex(4))
    tmp.write_text(content, encoding="utf8")
    tmp.chmod(mode)
    tmp.replace(path)


def port(s):
    if not s.isascii() or not s.isdigit() or not 1 <= int(s) <= 65535:
        raise argparse.ArgumentTypeError("端口范围为 1–65535")
    return int(s)


def containers(project, root):
    ids = run(
        "docker",
        "ps",
        "-aq",
        "--filter",
        "label=com.docker.compose.project=" + project,
        capture=True,
    ).split()
    if not ids:
        return {}
    services = {}
    for c in json.loads(run("docker", "inspect", *ids, capture=True)):
        name = c["Config"]["Labels"]["com.docker.compose.service"]
        if name not in ("server", "turn") or name in services:
            sys.exit("同名 Docker 项目已占用，请指定独立 --project")
        services[name] = c
    mounts = services.get("server", {}).get("Mounts", [])
    if not any(
        m["Destination"] == "/data"
        and m["Type"] == "bind"
        and Path(m["Source"]).resolve() == root / "data/server"
        for m in mounts
    ):
        sys.exit("已有同名服务使用其他数据目录，停止安装。可指定独立 --project")
    return services


def occupied(p, protocol="tcp", local=False):
    with socket.socket(
        socket.AF_INET, socket.SOCK_STREAM if protocol == "tcp" else socket.SOCK_DGRAM
    ) as sock:
        try:
            sock.bind(("127.0.0.1" if local else "0.0.0.0", p))
        except OSError:
            return True
    return False


def previous_settings(config, existing):
    if not config or config["services"]["server"].get("ports") == ["80:80", "443:443"]:
        if not existing and not config:
            return {}
        # 0.4.2 had only standalone mode. Keep the existing public origin.
        return dict(
            mode="standalone",
            port=443,
            http=80,
            public=443,
            performance="turn" in existing or "turn" in config.get("services", {}),
        )
    s = config["services"]["server"]
    proxy = s.get("environment", {}).get("DL_PROXY") == "1"
    ports = {p["target"]: int(p["published"]) for p in s["ports"]}
    return dict(
        mode="proxy" if proxy else "standalone",
        port=ports[8080 if proxy else 443],
        public=int(s.get("environment", {}).get("DL_PUBLIC_PORT", 443)),
        http=ports.get(80, 80),
        performance="turn" in config["services"],
        cert=next(
            (v["source"] for v in s["volumes"] if v["target"] == "/proxy-tls"), None
        ),
    )


def select(args, previous, existing):
    owned = {
        (int(b["HostPort"]), k.split("/")[-1])
        for c in existing.values()
        for k, bindings in (c["NetworkSettings"].get("Ports") or {}).items()
        for b in bindings or []
    }
    # Docker can publish via NAT even when no userspace socket is listening.
    published = run("docker", "ps", "--format", "{{.Ports}}", capture=True)
    bindings = [
        (int(first), int(last or first), proto)
        for first, last, proto in re.findall(
            r":(\d+)(?:-(\d+))?->[^/]+/(tcp|udp)", published
        )
    ]

    def busy(p, protocol="tcp", local=False):
        if (p, protocol) in owned:
            return False
        return occupied(p, protocol, local) or any(
            start <= p <= end and proto == protocol for start, end, proto in bindings
        )

    for p in (80, 443):
        print(f"TCP {p}:", "已占用" if busy(p) else "可用或本实例使用")
    mode = args.mode or previous.get("mode", "auto")
    http = args.http_port or previous.get("http", 80)
    if mode == "auto":
        mode = "proxy" if busy(http) or busy(443) else "standalone"
    proxy = mode == "proxy"
    if proxy and args.http_port:
        sys.exit("代理模式无需配置 HTTP 验证端口")
    explicit = args.port or (previous.get("port") if mode == previous.get("mode") else None)
    business = explicit or next(
        (p for p in range(17443, 17543) if not busy(p, local=proxy) and p != http), None
    )
    if not business or busy(business, local=proxy):
        sys.exit("业务端口已占用，请使用 --port 指定其他端口")
    if not proxy and (business == http or busy(http)):
        sys.exit("HTTP 验证端口冲突，请配置代理或使用 --http-port 并转发公网 80")
    public = (
        args.public_port
        or (
            previous.get("public")
            if mode == previous.get("mode") and (proxy or not args.port)
            else None
        )
        or (443 if proxy else business)
    )
    perf = (
        args.performance
        if args.performance is not None
        else previous.get("performance", False)
    )
    cert = args.tls_dir or previous.get("cert")
    if perf:
        if proxy:
            cert = Path(cert).resolve() if cert else None
            if not cert or not all(
                (cert / f).is_file() for f in ("privkey.pem", "fullchain.pem")
            ):
                sys.exit("代理高性能模式需要 --tls-dir，包含私钥与证书链")
        for p, proto in [(3478, "tcp"), (5349, "tcp"), (3478, "udp")] + [
            (n, "udp") for n in range(49160, 49258)
        ]:
            if busy(p, proto) or (
                proto == "tcp" and (p == business or not proxy and p == http)
            ):
                sys.exit(f"TURN 端口冲突 {p}/{proto}")
    print(f"部署方案 {mode}，业务端口 {business}，外部 HTTPS {public}，TURN {perf}")
    if proxy:
        print("请在现有 HTTPS 网关配置反向代理。仅绑定本机回环地址，不会修改现有网关。")
    return dict(
        mode=mode, port=business, http=http, public=public, performance=perf, cert=cert
    )


def plan(project, root, spec, stamp):
    proxy = spec["mode"] == "proxy"
    env = dict(
        os.environ,
        DL_PORT=str(spec["port"]),
        DL_HTTP_PORT=str(spec["http"]),
        DL_PUBLIC_PORT=str(spec["public"]),
        DL_TLS_DIR=str(spec["cert"] or ""),
    )
    files = ["-f", SOURCE / ("compose.proxy.yaml" if proxy else "compose.yaml")]
    if spec["performance"]:
        files += ["-f", SOURCE / "compose.performance.yaml"]
        if proxy:
            files += ["-f", SOURCE / "compose.proxy-tls.yaml"]
    cfg = json.loads(
        run(
            "docker",
            "compose",
            "-p",
            project,
            *files,
            "config",
            "--format",
            "json",
            capture=True,
            env=env,
        )
    )
    for name, s in cfg["services"].items():
        s["image"] = f"{project}-{name}:build-{stamp}"
        options = (
            ("DEBIAN_MIRROR", "PIP_INDEX_URL", "NPM_REGISTRY", "GOPROXY")
            if name == "server"
            else ("DEBIAN_MIRROR",)
        )
        for option in options:
            value = os.getenv("DL_BUILD_" + option)
            if value:
                if not value.startswith("https://") or "@" in value:
                    sys.exit("软件源必须是无凭据的 HTTPS 地址")
                s["build"].setdefault("args", {})[option] = value
        if name == "turn" and os.getenv("DL_BUILD_DEBIAN_MIRROR"):
            for ca in ("/etc/ssl/certs/ca-certificates.crt", "/etc/ssl/cert.pem"):
                if Path(ca).is_file():
                    cfg.setdefault("secrets", {})["apt_ca"] = {"file": ca}
                    s["build"]["secrets"] = [{"source": "apt_ca"}]
                    break
        for v in s.get("volumes", []):
            if v["type"] == "bind" and v["target"] in ("/data", "/etc/letsencrypt"):
                v["source"] = str(
                    root / "data" / ("server" if v["target"] == "/data" else "acme")
                )
    return cfg


HEALTH = """
import http.client,json,os,ssl
from pathlib import Path
proxy=os.getenv('DL_PROXY')=='1'
f=Path('/data/setup.json')
host='localhost'
if f.is_file():
 cfg=json.loads(f.read_text())
 host=cfg['domain'] or cfg['ip']
port=os.getenv('DL_PUBLIC_PORT','443')
if port!='443':host+=':'+port
c=http.client.HTTPConnection('127.0.0.1',8080,timeout=3) if proxy else http.client.HTTPSConnection('127.0.0.1',443,timeout=3,context=ssl._create_unverified_context())
c.request('GET','/healthz' if f.is_file() else '/setup/',headers={'Host':host,'X-Forwarded-Proto':'https','X-Real-IP':'127.0.0.1'})
r=c.getresponse()
data=r.read()
if r.status!=200:raise SystemExit(1)
if f.is_file():
 if json.loads(data)['status']!='ok':raise SystemExit(1)
 print('configured')
elif b'admin.js' not in data:raise SystemExit(1)
"""


def healthy(project, config, perf):
    for _ in range(60):
        try:
            status = compose(
                project,
                config,
                "exec",
                "-T",
                "server",
                "python3",
                "-c",
                HEALTH,
                timeout=7,
                stderr=sp.DEVNULL,
                capture=True,
            )
            if perf and status == "configured":
                compose(
                    project,
                    config,
                    "exec",
                    "-T",
                    "turn",
                    "test",
                    "-f",
                    "/run/turn-ready",
                    timeout=5,
                    stderr=sp.DEVNULL,
                )
            return
        except (sp.CalledProcessError, sp.TimeoutExpired):
            time.sleep(2)
    raise RuntimeError("启动健康检查未通过")


ARCHIVE = """
import tarfile,sys,os
from pathlib import PurePosixPath
restore=sys.argv[1]=='restore'
with tarfile.open('/backup/state.tar','r' if restore else 'x') as ar:
 if restore:
  for name in sys.argv[2:]:
   root='/'+name
   def checked(member,dest):
    checked=tarfile.data_filter(member,dest)
    return checked.replace(uid=member.uid,gid=member.gid,mode=member.mode & 0o777)
   for entry in ar.getmembers():
    p=PurePosixPath(entry.name)
    if p.is_absolute() or '..' in p.parts or entry.islnk():
     raise ValueError('Invalid backup entry')
    if not p.parts or p.parts[0]!=name:
     continue
    local=entry.replace(name=str(p.relative_to(name)))
    ar.extract(local,root,filter=checked,numeric_owner=True)
 else:
  for path in sys.argv[2:]:
   ar.add('/'+path,arcname=path)
"""


def backup(root, folder, config, restore=False):
    # The app data is owned by UID 65532, so use the existing server image.
    image = config["services"]["server"]["image"]
    mounts = [
        "-v",
        str(folder) + ":/backup",
        "-v",
        str(root / "data") + ":/state" + ("" if restore else ":ro"),
    ]
    targets = ["state"]
    for name, v in config.get("volumes", {}).items():
        if name in ("tls", "relay"):
            mounts += ["-v", v["name"] + ":/" + name + ("" if restore else ":ro")]
            targets.append(name)
    run(
        "docker",
        "run",
        "--rm",
        "--network",
        "none",
        *mounts,
        "--entrypoint",
        "python3",
        image,
        "-c",
        ARCHIVE,
        "restore" if restore else "save",
        *targets,
    )


def nginx(p):
    return f"""# Include in a dedicated HTTPS server block. Keep the original public Host.
location / {{
    proxy_pass http://127.0.0.1:{p};
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;
    proxy_buffering off;
    client_max_body_size 12m;
}}
"""


def main():
    parser = argparse.ArgumentParser(description="DevLauncher Server")
    parser.add_argument(
        "command",
        nargs="?",
        default="install",
        choices=["install", "update", "check", "logs", "status", "stop"],
    )
    parser.add_argument("--mode", choices=["auto", "proxy", "standalone"])
    parser.add_argument("--project", help="Docker Compose project, e.g. dl-office")
    parser.add_argument("--port", type=port)
    parser.add_argument("--public-port", type=port)
    parser.add_argument("--http-port", type=port)
    parser.add_argument("--tls-dir")
    speeds = parser.add_mutually_exclusive_group()
    speeds.add_argument("--performance", action="store_true", default=None)
    speeds.add_argument("--standard", action="store_false", dest="performance")
    args = parser.parse_args(sys.argv[2:])
    root = Path(sys.argv[1]).resolve()
    work = root / ".local"
    work.mkdir(parents=True, exist_ok=True)
    lock = (work / "lock").open("a")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    active = work / "active.json"
    old = json.loads(active.read_text("utf8")) if active.is_file() else {}
    project = args.project or old.get("name", PROJECT)
    if old and project != old["name"]:
        sys.exit("当前安装目录已绑定其他项目，请使用独立目录")
    run("docker", "compose", "version")
    if not re.fullmatch("[a-z0-9][a-z0-9_-]*", project):
        sys.exit("项目名只能使用小写字母、数字、短横线和下划线")
    print(
        "Docker",
        run(
            "docker",
            "version",
            "--format",
            "{{.Server.Version}} {{.Server.Os}}/{{.Server.Arch}}",
            capture=True,
        ),
    )
    existing = containers(project, root)
    if args.command in ("logs", "status", "stop"):
        if not active.exists():
            sys.exit("当前目录尚未安装")
        compose(
            project,
            active,
            *{
                "logs": ["logs", "--tail", "50", "server"],
                "stop": ["stop"],
                "status": ["ps"],
            }[args.command],
        )
        return
    if existing and not old:
        # Capture the previous Compose configuration and image IDs before a
        # first upgrade, even when the new source was unpacked beside 0.4.2.
        files = ["-f", root / "compose.yaml"]
        if "turn" in existing:
            files += ["-f", root / "compose.performance.yaml"]
        old = json.loads(
            run(
                "docker",
                "compose",
                "-p",
                project,
                *files,
                "config",
                "--format",
                "json",
                capture=True,
            )
        )
        srv = old["services"]["server"]
        legacy = existing["server"]["HostConfig"]["PortBindings"]
        if any(
            len(legacy.get(p) or []) != 1 or legacy[p][0]["HostPort"] != p.split("/")[0]
            for p in ["443/tcp", "80/tcp"]
        ):
            sys.exit("检测到非默认旧版端口，请保留原始部署目录并手动迁移")
        srv["ports"] = ["80:80", "443:443"]
        srv.get("environment", {}).pop("DL_PUBLIC_PORT", None)
        for name, c in existing.items():
            tag = f"{project}-{name}:previous-" + c["Image"].split(":")[-1][:16]
            old["services"][name]["image"] = tag
            if args.command != "check":
                run("docker", "image", "tag", c["Image"], tag)
        if args.command != "check":
            atomic(active, json.dumps(old))
    previous = previous_settings(old, existing)
    if not old and (root / "data/server/setup.json").exists():
        sys.exit("已有未纳管的数据，拒绝直接覆盖，请使用原安装目录升级")
    spec = select(args, previous, existing)
    stamp = time.strftime("%Y%m%d-%H%M%S") + "-" + secrets.token_hex(4)
    cfg = plan(project, root, spec, stamp)
    if args.command == "check":
        return
    candidate = work / ("candidate-" + stamp + ".json")
    atomic(candidate, json.dumps(cfg))
    compose(project, candidate, "build")
    snap = work / "backups" / stamp
    if old:
        snap.mkdir(parents=True)
        shutil.copyfile(active, snap / "compose.json")
    saved = False
    started = False
    try:
        if old:
            compose(project, active, "stop")
            backup(root, snap, old)
            saved = True
        started = True
        compose(project, candidate, "up", "-d", "--pull", "never", "--no-build")
        healthy(project, candidate, spec["performance"])
        if previous.get("performance") and not spec["performance"]:
            compose(project, active, "rm", "-sf", "turn")
    except (Exception, KeyboardInterrupt):
        if started:
            compose(project, candidate, "down")
        if old:
            if saved:
                (root / "data").rename(snap / "failed-data")
                (root / "data").mkdir()
                backup(root, snap, old, restore=True)
            compose(project, active, "up", "-d", "--pull", "never", "--no-build")
            healthy(project, active, previous["performance"])
            print("旧版已恢复。", file=sys.stderr)
        raise
    candidate.replace(active)
    atomic(work / "current", str(SOURCE) + "\n")
    for shell in ("install.sh", "deploy.sh"):
        if SOURCE != root:
            atomic(root / shell, (SOURCE / shell).read_text("utf8"), 0o755)
        elif not os.access(root / shell, os.X_OK):
            (root / shell).chmod(0o755)
    if spec["mode"] == "proxy":
        atomic(work / "nginx.conf", nginx(spec["port"]))
        print(
            "将以下文件中的 location 加入对应 HTTPS 站点后，检查网关配置并重载：",
            work / "nginx.conf",
        )
    print("服务已启动。安装目录", root)
    suffix = "" if spec["public"] == 443 else ":" + str(spec["public"])
    print("首次设置 https://<域名或IP>" + suffix + "/setup/")
    print("安装码和临时证书指纹请在安装目录运行 ./install.sh logs 查看。")


if __name__ == "__main__":
    try:
        main()
    except (sp.CalledProcessError, RuntimeError, OSError) as exc:
        sys.exit(str(exc))
