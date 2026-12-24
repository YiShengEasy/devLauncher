"""Isolated upgrade and HTTP restore test. Requires local PostgreSQL and Node."""
import contextlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import time
from urllib.parse import quote
from urllib.request import build_opener, ProxyHandler, Request

API = Path(__file__).resolve().parents[1]
PG_BIN = Path(subprocess.check_output(["pg_config", "--bindir"], text=True).strip())


# Start with the two tables as they existed before either optional column.
LEGACY = """
create table sync_keys (
  id uuid primary key, key_hash text not null unique, label text,
  created_at timestamptz not null default now(), last_used_at timestamptz
);
create table sync_snapshots (
  id uuid primary key, sync_key_id uuid not null references sync_keys(id) on delete cascade,
  device_name text, app_version text, schema_version integer not null,
  content_hash text not null, keyboard_config jsonb not null, quickmemory_data jsonb not null,
  created_at timestamptz not null default now()
);
insert into sync_keys(id,key_hash) values(gen_random_uuid(), 'legacy-row');
insert into sync_snapshots(id,sync_key_id,schema_version,content_hash,keyboard_config,quickmemory_data)
  select gen_random_uuid(),id,1,'legacy-hash','{}','{}' from sync_keys;
"""


@contextlib.contextmanager
def child(command, env, log):
    with log.open("w") as stream:
        proc = subprocess.Popen(command, env=env, stdout=stream, stderr=subprocess.STDOUT)
        try:
            yield proc
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()


def wait_ready(proc, probe, log):
    deadline = time.monotonic() + 12
    while proc.poll() is None and time.monotonic() < deadline:
        result = probe()
        if result:
            return result
        time.sleep(0.1)
    raise RuntimeError(log.read_text()[-1500:] or "service did not start")


def check(root):
    env = {k: v for k, v in os.environ.items() if not k.startswith(("PG", "SYNC_API_", "DATABASE_URL"))}
    # Keep PostgreSQL off TCP and never connect to an existing database.
    data = root / "cluster"
    pg_log = root / "pg.log"
    socket = ["-h", str(root), "-U", "sync_test", "-d", "postgres", "-p", "5432"]
    subprocess.run([PG_BIN / "initdb", "-D", data, "-A", "trust", "-U", "sync_test",
                    "--no-locale", "-E", "UTF8"], env=env, check=True, timeout=30, stdout=subprocess.DEVNULL)

    def sql(statement):
        return subprocess.check_output([PG_BIN / "psql", *socket, "-XAtq", "-v", "ON_ERROR_STOP=1"],
                                       text=True, input=statement, timeout=10, env=env).strip()

    with child([PG_BIN / "postgres", "-D", data, "-k", root, "-h", "", "-p", "5432"], env, pg_log) as pg:
        wait_ready(pg, lambda: subprocess.run([PG_BIN / "pg_isready", *socket, "-q"],
                                              env=env, timeout=5).returncode == 0, pg_log)
        sql(LEGACY)
        env.update(DATABASE_URL="postgresql://sync_test@localhost/postgres?host=" + quote(str(root), safe=""),
                   SYNC_API_HOST="127.0.0.1", SYNC_API_PORT="0")
        server = API / "src/server.mjs"
        # Optionally use an offline dependency cache without changing the checkout.
        if "SYNC_TEST_NODE_MODULES" in env:
            shutil.copytree(API / "src", root / "src")
            shutil.copy(API / "schema.sql", root)
            (root / "node_modules").symlink_to(Path(env["SYNC_TEST_NODE_MODULES"]).resolve())
            server = root / "src/server.mjs"
        log = root / "api.log"
        with child(["node", server], env, log) as api:
            match = wait_ready(api, lambda: re.search(r"listening on (\d+)", log.read_text()), log)
            # The startup migration ran on an old database. Reapply it as a deployment job.
            subprocess.run(["node", server, "--migrate-only"], check=True, timeout=20, env=env)
            old = sql("select content_hash, projecttasks_data, totp_tokens is null from sync_snapshots")
            if old != "legacy-hash|{}|t":
                raise RuntimeError("legacy snapshot changed during upgrade")
            print("PASS startup and repeated migration preserved legacy snapshots", flush=True)
            # Drive the service directly so this suite needs no desktop checkout.
            http = build_opener(ProxyHandler({}))

            def call(path, body=None, key=None):
                headers = {"Content-Type": "application/json"}
                if key:
                    headers["Authorization"] = "Bearer " + key
                url = f"http://127.0.0.1:{match.group(1)}/api/sync/{path}"
                req = Request(url, None if body is None else json.dumps(body).encode(), headers)
                with http.open(req, timeout=5) as res:
                    return json.load(res)

            key = call("keys", {})["syncKey"]
            base = {"schemaVersion": 1, "keyboardConfig": {}, "quickmemoryData": {}}
            tokens = [{"id": "test", "name": "sample", "secret": "fixture"}]
            for payload, expected in [({"totpTokens": tokens}, tokens), ({}, tokens),
                                      ({"totpTokens": None}, tokens), ({"totpTokens": []}, [])]:
                receipt = call("snapshots", {**base, **payload}, key)["snapshot"]
                status = call("status", key=key)["latestSnapshot"]
                latest = call("snapshots/latest", key=key)["snapshot"]
                if "totpTokens" in receipt or "totpTokens" in status or status["totpCount"] != len(expected):
                    raise RuntimeError("incorrect metadata")
                if latest["totpTokens"] != expected or receipt["id"] != latest["id"]:
                    raise RuntimeError("incorrect restore")
            if sql("select count(*) from sync_snapshots") != "5":
                raise RuntimeError("missing snapshot history")
            print("PASS HTTP snapshots, token preservation and explicit clearing", flush=True)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="dl-sync-", dir="/tmp") as tmp:
        check(Path(tmp).resolve())
