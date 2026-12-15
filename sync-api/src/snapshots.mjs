import crypto from "node:crypto";

export function validateSnapshotBody(body) {
  if (!body || typeof body !== "object") return "payload must be an object";
  if (body.schemaVersion !== 1) return "schemaVersion must be 1";
  if (!body.keyboardConfig || typeof body.keyboardConfig !== "object") return "keyboardConfig must be an object";
  if (!body.quickmemoryData || typeof body.quickmemoryData !== "object") return "quickmemoryData must be an object";
  if (body.projecttasksData !== undefined && (!body.projecttasksData || typeof body.projecttasksData !== "object")) {
    return "projecttasksData must be an object";
  }
  if (body.totpTokens != null) {
    if (!Array.isArray(body.totpTokens)) return "totpTokens must be an array";
    const ids = new Set();
    for (const token of body.totpTokens) {
      if (!token || typeof token.id !== "string" || !token.id || ids.has(token.id)
        || typeof token.name !== "string" || typeof token.secret !== "string" || !token.secret.trim()) {
        return "invalid totpTokens entry";
      }
      ids.add(token.id);
    }
  }
  return null;
}

function snapshotResponse(row, includePayload) {
  const base = {
    id: row.id,
    schemaVersion: row.schema_version,
    deviceName: row.device_name,
    appVersion: row.app_version,
    contentHash: row.content_hash,
    createdAt: row.created_at,
    totpCount: row.totp_count,
  };

  if (!includePayload) return base;

  return {
    ...base,
    keyboardConfig: row.keyboard_config,
    quickmemoryData: row.quickmemory_data,
    projecttasksData: row.projecttasks_data,
    totpTokens: row.totp_tokens,
  };
}

const metadata = `id, schema_version, device_name, app_version, content_hash, created_at,
                  jsonb_array_length(totp_tokens) as totp_count`;

export async function saveSnapshot(pool, keyId, body) {
  const id = crypto.randomUUID();
  const deviceName = typeof body.deviceName === "string" ? body.deviceName.slice(0, 160) : null;
  const appVersion = typeof body.appVersion === "string" ? body.appVersion.slice(0, 80) : null;
  const contentHash = typeof body.contentHash === "string" && body.contentHash
    ? body.contentHash
    : crypto.createHash("sha256").update(JSON.stringify(body)).digest("hex");

  const { rows } = await pool.query(
    `insert into sync_snapshots (
       id, sync_key_id, device_name, app_version, schema_version,
       content_hash, keyboard_config, quickmemory_data, projecttasks_data, totp_tokens
     ) values (
       $1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb,
       coalesce($10::jsonb, (
         select totp_tokens from sync_snapshots
         where sync_key_id = $2 and totp_tokens is not null
         order by created_at desc limit 1
       ))
     )
     returning ${metadata}`,
    [
      id,
      keyId,
      deviceName,
      appVersion,
      body.schemaVersion,
      contentHash,
      JSON.stringify(body.keyboardConfig),
      JSON.stringify(body.quickmemoryData),
      JSON.stringify(body.projecttasksData ?? {}),
      // Missing on older clients. SQL NULL keeps the last list, while [] clears it.
      body.totpTokens == null ? null : JSON.stringify(body.totpTokens),
    ],
  );

  return snapshotResponse(rows[0], false);
}

export async function readLatestSnapshot(pool, keyId, includePayload) {
  const { rows } = await pool.query(
    `select ${metadata}${includePayload ? ", keyboard_config, quickmemory_data, projecttasks_data, totp_tokens" : ""}
       from sync_snapshots
      where sync_key_id = $1
      order by created_at desc
      limit 1`,
    [keyId],
  );

  return rows[0] ? snapshotResponse(rows[0], includePayload) : null;
}
