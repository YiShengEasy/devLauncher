import assert from "node:assert/strict";
import test from "node:test";
import { readLatestSnapshot, saveSnapshot, validateSnapshotBody } from "../src/snapshots.mjs";

const base = { schemaVersion: 1, keyboardConfig: {}, quickmemoryData: {} };
const token = { id: "sample", name: "Test", secret: "fixture" };

test("accepts legacy snapshots and portable token records, rejecting malformed entries", () => {
  for (const totpTokens of [undefined, null, [], [token]]) {
    assert.equal(validateSnapshotBody({ ...base, totpTokens }), null);
  }
  for (const totpTokens of [{}, [null], [{ ...token, secret: undefined }], [{ ...token, secret: " " }], [token, token]]) {
    assert.match(validateSnapshotBody({ ...base, totpTokens }), /totpTokens/);
  }
});

test("legacy uploads preserve the list, explicit empty arrays clear it", async () => {
  for (const totpTokens of [undefined, null, [], [token]]) {
    const pool = {
      async query(sql, params) {
        assert.match(sql, /coalesce\(\$10::jsonb/);
        assert.match(sql, /where sync_key_id = \$2 and totp_tokens is not null/);
        assert.equal(params[1], "key");
        assert.equal(params[9], totpTokens == null ? null : JSON.stringify(totpTokens));
        return { rows: [{ totp_count: totpTokens?.length ?? 1, totp_tokens: [token] }] };
      },
    };
    const receipt = await saveSnapshot(pool, "key", { ...base, totpTokens });
    assert.equal(receipt.totpCount, totpTokens?.length ?? 1);
    assert.equal("totpTokens" in receipt, false);
  }
});

test("status exposes only the count and downloads distinguish absent and empty lists", async () => {
  for (const tokens of [null, [], [token]]) {
    const count = tokens?.length ?? null;
    const pool = {
      async query() {
        return { rows: [{ totp_count: count, totp_tokens: tokens }] };
      },
    };
    const status = await readLatestSnapshot(pool, "key", false);
    assert.equal(status.totpCount, count);
    assert.equal("totpTokens" in status, false);
    const snapshot = await readLatestSnapshot(pool, "key", true);
    assert.equal(snapshot.totpCount, count);
    assert.deepEqual(snapshot.totpTokens, tokens);
  }
});
