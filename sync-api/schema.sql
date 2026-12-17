begin;
set local lock_timeout = '15s';
-- Concurrent replicas must not race to create the same tables.
select pg_advisory_xact_lock(hashtext('devlauncher.sync.schema'));

create table if not exists sync_keys (
  id uuid primary key,
  key_hash text not null unique,
  label text,
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);

create table if not exists sync_snapshots (
  id uuid primary key,
  sync_key_id uuid not null references sync_keys(id) on delete cascade,
  device_name text,
  app_version text,
  schema_version integer not null,
  content_hash text not null,
  keyboard_config jsonb not null,
  quickmemory_data jsonb not null,
  projecttasks_data jsonb not null default '{}'::jsonb,
  totp_tokens jsonb,
  created_at timestamptz not null default now()
);

alter table sync_snapshots
  add column if not exists projecttasks_data jsonb not null default '{}'::jsonb;

alter table sync_snapshots
  add column if not exists totp_tokens jsonb;

create index if not exists sync_snapshots_key_created_idx
  on sync_snapshots(sync_key_id, created_at desc);

commit;
