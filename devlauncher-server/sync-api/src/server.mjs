import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import http from "node:http";
import { promisify } from "node:util";
import pg from "pg";
import { readLatestSnapshot, saveSnapshot, validateSnapshotBody } from "./snapshots.mjs";

const { Pool } = pg;
const scrypt = promisify(crypto.scrypt);

const PORT = Number(process.env.SYNC_API_PORT ?? "8787");
const DATABASE_URL = process.env.DATABASE_URL;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

if (!DATABASE_URL) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

const pool = new Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 10000 });
const migrateOnly = process.argv.includes("--migrate-only");
try {
  if (migrateOnly || process.env.SYNC_API_AUTO_MIGRATE !== "0") {
    const schema = await readFile(new URL("../schema.sql", import.meta.url), "utf8");
    await pool.query(schema);
  }
  // An application role without DDL rights may rely on a deployment migration.
  await pool.query("select projecttasks_data, totp_tokens from sync_snapshots limit 0");
} catch (err) {
  console.error("Sync database setup failed. Check database access and schema.", err.code ?? "");
  await pool.end();
  process.exit(1);
}

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(payload);
}

function notFound(res) {
  json(res, 404, { error: "not_found" });
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const error = new Error("request body too large");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }

  if (chunks.length === 0) return {};

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error("invalid json");
    error.statusCode = 400;
    throw error;
  }
}

function getBearerToken(req) {
  const header = req.headers.authorization ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match?.[1]?.trim() ?? "";
}

function createSyncKey() {
  return `dlsk_${crypto.randomBytes(32).toString("base64url")}`;
}

async function hashSyncKey(syncKey) {
  const salt = crypto.randomBytes(16).toString("base64url");
  const derived = await scrypt(syncKey, salt, 32);
  return `scrypt$v1$${salt}$${derived.toString("base64url")}`;
}

async function verifySyncKey(syncKey, storedHash) {
  const parts = storedHash.split("$");
  if (parts.length !== 4 || parts[0] !== "scrypt" || parts[1] !== "v1") {
    return false;
  }
  const [, , salt, expected] = parts;
  const derived = await scrypt(syncKey, salt, 32);
  const expectedBuffer = Buffer.from(expected, "base64url");
  return derived.length === expectedBuffer.length && crypto.timingSafeEqual(derived, expectedBuffer);
}

async function authenticate(req) {
  const token = getBearerToken(req);
  if (!token) return null;

  const { rows } = await pool.query("select id, key_hash from sync_keys order by created_at desc");
  for (const row of rows) {
    if (await verifySyncKey(token, row.key_hash)) {
      await pool.query("update sync_keys set last_used_at = now() where id = $1", [row.id]);
      return { id: row.id };
    }
  }
  return null;
}

async function createKey(req, res) {
  const body = await readJson(req);
  const syncKey = typeof body.syncKey === "string" && body.syncKey.trim() ? body.syncKey.trim() : createSyncKey();
  const label = typeof body.label === "string" && body.label.trim() ? body.label.trim().slice(0, 120) : null;
  const id = crypto.randomUUID();
  const keyHash = await hashSyncKey(syncKey);

  await pool.query("insert into sync_keys (id, key_hash, label) values ($1, $2, $3)", [id, keyHash, label]);
  json(res, 201, { id, syncKey, label });
}

async function status(req, res) {
  const key = await authenticate(req);
  if (!key) return json(res, 401, { error: "invalid_sync_key" });

  const latestSnapshot = await readLatestSnapshot(pool, key.id, false);
  json(res, 200, { latestSnapshot });
}

async function createSnapshot(req, res) {
  const key = await authenticate(req);
  if (!key) return json(res, 401, { error: "invalid_sync_key" });

  const body = await readJson(req);
  const validationError = validateSnapshotBody(body);
  if (validationError) return json(res, 400, { error: "invalid_snapshot", message: validationError });

  const snapshot = await saveSnapshot(pool, key.id, body);
  json(res, 201, { snapshot });
}

async function latestSnapshot(req, res) {
  const key = await authenticate(req);
  if (!key) return json(res, 401, { error: "invalid_sync_key" });

  const snapshot = await readLatestSnapshot(pool, key.id, true);
  if (!snapshot) return json(res, 404, { error: "snapshot_not_found" });
  json(res, 200, { snapshot });
}

async function route(req, res) {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");

  if (req.method === "GET" && url.pathname === "/healthz") {
    return json(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/api/sync/keys") {
    return createKey(req, res);
  }
  if (req.method === "GET" && url.pathname === "/api/sync/status") {
    return status(req, res);
  }
  if (req.method === "POST" && url.pathname === "/api/sync/snapshots") {
    return createSnapshot(req, res);
  }
  if (req.method === "GET" && url.pathname === "/api/sync/snapshots/latest") {
    return latestSnapshot(req, res);
  }

  return notFound(res);
}

const server = http.createServer(async (req, res) => {
  try {
    await route(req, res);
  } catch (error) {
    const statusCode = Number(error.statusCode) || 500;
    json(res, statusCode, { error: statusCode >= 500 ? "internal_server_error" : error.message });
  }
});

if (migrateOnly) {
  await pool.end();
  console.log("Sync database schema is ready");
} else {
  server.listen(PORT, process.env.SYNC_API_HOST ?? "0.0.0.0", () => {
    console.log(`DevLauncher sync API listening on ${server.address().port}`);
  });
}
