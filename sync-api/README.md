# DevLauncher Sync API

Small private API for DevLauncher cloud sync snapshots.

## Environment

```bash
DATABASE_URL=postgres://devlauncher:devlauncher@127.0.0.1:5432/devlauncher_sync
SYNC_API_PORT=8787
```

## Database

The API runs `schema.sql` before listening for requests. The migration runs in
one transaction and serializes concurrent starts with a PostgreSQL advisory
lock. An existing database keeps its keys and snapshot history. Server startup
fails if the migration or the required column check fails.

For deployments with separate roles, run the following command once using a
database role allowed to alter tables. Then set `SYNC_API_AUTO_MIGRATE=0` on
the service and start it with its regular database role. The service will
still check the required columns on startup.

```bash
npm run migrate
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

## Verification

Run `npm test` for the snapshot contract tests. Run `npm run test:restore`
from this directory to exercise an upgrade and a complete desktop restore.
It requires Python 3, local PostgreSQL binaries available via `pg_config`,
Node dependencies installed with `npm install`, and the desktop Rust build
dependencies available offline. Run under a regular user account.

The restore test starts a fresh PostgreSQL cluster on a private Unix socket
and a loopback API on a random port. It checks that an old row survives two
migrations, then uses the desktop Rust upload, restore and TOTP code paths
with two temporary client directories. It verifies carried-forward tokens,
code equality, explicit clearing and local backup. It stops both processes
and removes the temporary data on exit.
