"""Load actual pilot configs and exercise their Vite proxies against a loopback probe."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import select
import shutil
from types import SimpleNamespace
import subprocess
import tempfile
import time

import launch

# Compile a separate entry point in the same module via a Go overlay. It imports
# the project's own configuration package, never the business service startup.
PROBE = r'''
package main
import (
 "fmt"
 "net"
 "net/http"
 "time"
 "os"
 "strconv"
 CONFIG_IMPORTS
)
func main() {
 LOAD_CONFIG
 if port != os.Args[2] { fmt.Println("PORT_MISMATCH"); os.Exit(1) }
 l, err := net.Listen("tcp", "127.0.0.1:0")
 if err != nil { os.Exit(1) }
 fmt.Println("READY", l.Addr().String())
 time.AfterFunc(30*time.Second, func(){os.Exit(1)})
 http.Serve(l, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
   if r.URL.Path != os.Args[3] { http.NotFound(w, r); return }
   fmt.Fprint(w, "probe-ok")
   time.AfterFunc(100*time.Millisecond, func(){os.Exit(0)})
 }))
}
'''

VITE = r'''
import { createServer } from 'vite';
const [target, prefix] = process.argv.slice(2);
const server = await createServer({
  cacheDir: '.test-cache', logLevel: 'silent', base: '/', clearScreen: false,
  server: {host: '127.0.0.1', open: false, port: 0, strictPort: true, hmr: false, watch: null},
  plugins: [{name:'isolated-probe', enforce:'post', configResolved(config) {
    const rule = config.server.proxy?.[prefix];
    if (!rule || typeof rule !== 'object') throw new Error('Missing proxy');
    config.server.proxy = { [prefix]: {...rule, target} };
  }}],
});
try {
  await server.listen();
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port;
  const home = await fetch(origin);
  if (!home.ok || !(await home.text()).includes('/@vite/client')) throw new Error('Missing Vite entry');
  const probe = await fetch(origin + prefix + '/__devlauncher_probe');
  if (!probe.ok || await probe.text() !== 'probe-ok') throw new Error('Proxy failed');
} finally { await server.close(); }
'''

def verify(item):
    name, project = item
    root = Path(project["root"]).expanduser().resolve(strict=True)
    module = (root / "go.mod").read_text(encoding="utf-8").split()[1]
    if name == "iotda":
        imports = f'"{module}/config"'
        load = 'if config.Load(false) != nil { os.Exit(1) }; port := config.GCfg.Server.Port'
        prefix = "/v1"
    else:
        imports = f'"{module}/internal/config"; "github.com/zeromicro/go-zero/core/conf"'
        load = 'var c config.Config; if conf.Load(os.Args[1], &c) != nil { os.Exit(1) }; port := strconv.Itoa(c.Port)'
        prefix = "/api"
    with tempfile.TemporaryDirectory(prefix="devlauncher-pilot-") as tmp:
        work = Path(tmp).resolve()
        entry = work / "main.go"
        entry.write_text(PROBE.replace("CONFIG_IMPORTS", imports).replace("LOAD_CONFIG", load)
                         .replace('"strconv"', '"strconv"' if name == "iotdm" else ''), encoding="utf-8")
        overlay = work / "overlay.json"
        overlay.write_text(json.dumps({"Replace": {str(root / "devlauncher_probe/main.go"): str(entry)}}))
        env = {k:v for k,v in os.environ.items() if not k.startswith(("IOTDA_", "VITE_"))}
        env.update(GOPROXY="off", GOWORK="off", GOFLAGS="", NO_PROXY="127.0.0.1")
        probe = work / "probe"
        build = subprocess.run(["go", "build", "-mod=vendor", "-buildvcs=false", "-overlay", str(overlay),
                                "-o", str(probe), "./devlauncher_probe"], cwd=root, env=env,
                               capture_output=True, timeout=150)
        if build.returncode:
            raise RuntimeError(f"{name}: Go probe build failed: " + build.stderr.decode(errors="replace")[:350])
        for plan in ("local", "sl"):
            started = time.monotonic()
            args = SimpleNamespace(plan=plan, digest=launch.plan_digest(project, plan), config=None, reuse=False)
            _, _, config, services = launch.resolve(project, args)
            source = services[1]["cwd"]
            dest = work / plan
            dest.mkdir()
            for filename in ("index.html", "vite.config.ts", "package.json", "tsconfig.json", "jsconfig.json"):
                if (source / filename).is_file():
                    shutil.copyfile(source / filename, dest / filename)
            (dest / "src").symlink_to(source / "src", target_is_directory=True)
            modules = dest / "node_modules"
            modules.mkdir()
            for dep in (source / "node_modules").iterdir():
                if not dep.name.startswith("."):
                    (modules / dep.name).symlink_to(dep, target_is_directory=dep.is_dir())
            (dest / "probe.mjs").write_text(VITE, encoding="utf-8")
            (dest / "custom").mkdir()
            if name == "iotda":
                (dest / "custom/app.ini").symlink_to(config)
            with subprocess.Popen([str(probe), str(config), str(services[0]["ports"][0]),
                                   (prefix if name == "iotda" else "") + "/__devlauncher_probe"],
                                  cwd=dest, env=env, stdout=subprocess.PIPE, bufsize=0, stderr=subprocess.DEVNULL) as child:
                try:
                    deadline = time.monotonic() + 10
                    while True:
                        if not select.select([child.stdout], [], [], max(0, deadline - time.monotonic()))[0]:
                            raise RuntimeError(f"{name} {plan}: config timeout")
                        line = child.stdout.readline()
                        if not line or b"PORT_MISMATCH" in line:
                            raise RuntimeError(f"{name} {plan}: " + ("port mismatch" if line else "config failed"))
                        if line.startswith(b"READY 127.0.0.1:"):
                            break
                    origin = "http://" + line.split()[1].decode()
                    vite = subprocess.run(["node", "probe.mjs", origin, prefix], cwd=dest, env=env,
                                          capture_output=True, timeout=25)
                    if vite.returncode:
                        raise RuntimeError(f"{name} {plan}: Vite or proxy failed: "+vite.stderr.decode(errors="replace")[-400:])
                    print(f"PASS {name} {plan} config + port + Vite HTTP + proxy {time.monotonic()-started:.2f}s")
                finally:
                    if child.poll() is None:
                        try:
                            child.wait(timeout=1)
                        except subprocess.TimeoutExpired:
                            child.kill()
                            child.wait(timeout=4)

if __name__ == "__main__":
    projects = json.loads(launch.CATALOG.read_text(encoding="utf-8"))["projects"]
    with ThreadPoolExecutor(2) as pool:
        list(pool.map(verify, [(name, projects[name]) for name in ("iotda", "iotdm")]))
