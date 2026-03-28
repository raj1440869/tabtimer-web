-- ══════════════════════════════════════════════════════════
--  Tab Timer — Supabase Schema + RLS Policies
--  Run this entire file in Supabase SQL Editor
-- ══════════════════════════════════════════════════════════

-- Sessions: one row per domain visit block
create table if not exists sessions (
  id          uuid        primary key default gen_random_uuid(),
  user_id     uuid        not null references auth.users on delete cascade,
  domain      text        not null,
  total_ms    bigint      not null default 0,
  visits      jsonb       not null default '[]',
  timestamp   timestamptz not null,
  created_at  timestamptz not null default now()
);

create index if not exists sessions_user_id_idx   on sessions (user_id);
create index if not exists sessions_timestamp_idx  on sessions (user_id, timestamp desc);
create index if not exists sessions_domain_idx     on sessions (user_id, domain);

-- Switch cache: Ollama's verdict on each tab switch, keyed by from|label||to|label
create table if not exists switch_cache (
  id          uuid        primary key default gen_random_uuid(),
  user_id     uuid        not null references auth.users on delete cascade,
  cache_key   text        not null,
  logical     boolean     not null,
  reason      text        not null default '',
  created_at  timestamptz not null default now(),
  unique (user_id, cache_key)
);

create index if not exists switch_cache_user_key_idx on switch_cache (user_id, cache_key);

-- ── Row Level Security ──────────────────────────────────────

alter table sessions    enable row level security;
alter table switch_cache enable row level security;

-- Sessions: users can only see/touch their own rows
create policy "sessions: select own"
  on sessions for select using (auth.uid() = user_id);

create policy "sessions: insert own"
  on sessions for insert with check (auth.uid() = user_id);

create policy "sessions: update own"
  on sessions for update using (auth.uid() = user_id);

create policy "sessions: delete own"
  on sessions for delete using (auth.uid() = user_id);

-- Switch cache: same isolation
create policy "switch_cache: select own"
  on switch_cache for select using (auth.uid() = user_id);

create policy "switch_cache: insert own"
  on switch_cache for insert with check (auth.uid() = user_id);

create policy "switch_cache: update own"
  on switch_cache for update using (auth.uid() = user_id);

create policy "switch_cache: delete own"
  on switch_cache for delete using (auth.uid() = user_id);

-- ── Helper: upsert a session (called from extension) ────────
-- The extension calls the REST API directly; no function needed.
-- But this view makes it easy to query aggregate stats server-side later.

create or replace view user_domain_totals as
  select
    user_id,
    domain,
    sum(total_ms)     as total_ms,
    count(*)          as session_count,
    max(timestamp)    as last_seen
  from sessions
  group by user_id, domain;
