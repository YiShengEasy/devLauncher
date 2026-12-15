# DevLauncher Sync API

Small private API for DevLauncher cloud sync snapshots.

## Environment

```bash
DATABASE_URL=postgres://devlauncher:devlauncher@127.0.0.1:5432/devlauncher_sync
SYNC_API_PORT=8787
```

## Database

Apply the idempotent schema before starting or upgrading the API.

```bash
psql "$DATABASE_URL" -f schema.sql
```

## Run

```bash
npm install
npm start
```

Create a sync key:

```bash
curl -sS -X POST http://127.0.0.1:8787/api/sync/keys \
  -H 'content-type: application/json' \
  -d '{"label":"primary"}'
```

The raw `syncKey` is shown once. Store it in DevLauncher settings.

## Token snapshots

Schema version 1 accepts an optional `totpTokens` array of records with string
`id`, `name` and `secret` fields. Omitting it or sending `null` keeps the last
list for the same sync key. Sending `[]` clears the list in the new snapshot.
An uninitialized list has `totpCount: null`. A cleared list has `totpCount: 0`.

Upload receipts and status responses only include the count. Authenticated
downloads of the latest snapshot include the list. The database and its
backups contain the original token secrets. Protect access to them and use
HTTPS for remote connections.

Run `npm test` for the snapshot contract tests.
