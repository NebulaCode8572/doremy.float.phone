-- Float AMSG2: isolated cloud state for the SullyOS-style proactive-message path.
-- This is intentionally separate from push_jobs / push_outbox. Do not route AMSG2
-- tasks through the legacy timed_task queue; keeping both stores separate is required
-- for reliable A/B verification.
--
-- fire_pack is encrypted JSON supplied by the client. It is refreshed as chat state
-- changes; the runner reads the latest pack when a task fires (not a frozen request).
-- The pack must contain only the data needed to reconstruct the character's chat
-- context and provider request. Never store plaintext provider credentials here.

create table if not exists public.amsg2_user_settings (
  user_id text primary key,
  active_engine text not null default 'legacy'
    check (active_engine in ('legacy', 'amsg2')),
  daily_limit integer not null default 0 check (daily_limit = 0),
  min_interval_minutes integer not null default 60 check (min_interval_minutes >= 60),
  max_consecutive_no_reply integer not null default 2
    check (max_consecutive_no_reply between 1 and 5),
  updated_at timestamptz not null default now()
);

create table if not exists public.amsg2_fire_packs (
  user_id text not null,
  session_id text not null,
  character_id text not null,
  revision bigint not null default 1 check (revision > 0),
  fire_pack jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, session_id)
);

create table if not exists public.amsg2_tasks (
  id text primary key,
  user_id text not null,
  session_id text not null,
  character_id text not null,
  fire_at timestamptz not null,
  intent text not null,
  announce_mode text not null default 'silent'
    check (announce_mode in ('silent', 'chat_bubble')),
  status text not null default 'pending'
    check (status in ('pending', 'running', 'done', 'cancelled', 'failed')),
  fire_pack_revision bigint not null check (fire_pack_revision > 0),
  result_note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists amsg2_tasks_due_idx
  on public.amsg2_tasks (status, fire_at);
create index if not exists amsg2_tasks_user_session_idx
  on public.amsg2_tasks (user_id, session_id, created_at desc);
create unique index if not exists amsg2_tasks_one_pending_per_session_idx
  on public.amsg2_tasks (user_id, session_id)
  where status in ('pending', 'running');

create table if not exists public.amsg2_outbox (
  id text primary key,
  user_id text not null,
  task_id text not null references public.amsg2_tasks(id) on delete cascade,
  session_id text not null,
  raw_text text not null,
  meta jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  consumed_at timestamptz
);

create index if not exists amsg2_outbox_user_idx
  on public.amsg2_outbox (user_id, consumed_at, created_at);

alter table public.amsg2_user_settings enable row level security;
alter table public.amsg2_fire_packs enable row level security;
alter table public.amsg2_tasks enable row level security;
alter table public.amsg2_outbox enable row level security;

-- The app accesses these records only through the authenticated Edge Function
-- gateway using the server-side service role. No direct Data API access.
revoke all on public.amsg2_user_settings from anon, authenticated;
revoke all on public.amsg2_fire_packs from anon, authenticated;
revoke all on public.amsg2_tasks from anon, authenticated;
revoke all on public.amsg2_outbox from anon, authenticated;
grant all on public.amsg2_user_settings to service_role;
grant all on public.amsg2_fire_packs to service_role;
grant all on public.amsg2_tasks to service_role;
grant all on public.amsg2_outbox to service_role;
