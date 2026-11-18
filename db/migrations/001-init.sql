-- rollback: drop table if exists audit_log; drop table if exists api_keys; delete from schema_migrations where name = '001-init.sql';

create table api_keys (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(btrim(name)) between 1 and 80),
  email text not null check (position('@' in email) > 1 and email = lower(email)),
  role text not null check (role in ('admin', 'member', 'readonly')),
  key_hash text not null unique check (key_hash ~ '^[a-f0-9]{64}$'),
  prefix text not null unique check (length(prefix) between 8 and 24),
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

create table audit_log (
  id bigint generated always as identity primary key,
  api_key_id uuid not null references api_keys (id),
  tool text not null check (length(tool) between 1 and 64),
  target text not null check (length(target) <= 300),
  success boolean not null,
  created_at timestamptz not null default now()
);

create index audit_log_key_created_idx on audit_log (api_key_id, created_at desc);
