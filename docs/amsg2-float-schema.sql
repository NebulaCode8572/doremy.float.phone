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
  last_user_message_at timestamptz,
  context_built_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, session_id)
);

alter table public.amsg2_fire_packs
  add column if not exists context_built_at timestamptz not null default now();

-- The currently-bound chat provider and sampling parameters are encrypted separately
-- from the prompt pack. One profile per account/session, refreshed when the binding changes.
create table if not exists public.amsg2_provider_profiles (
  user_id text not null,
  session_id text not null,
  character_id text not null,
  provider_profile jsonb not null,
  context_built_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, session_id)
);
alter table public.amsg2_provider_profiles
  add column if not exists context_built_at timestamptz not null default now();


create table if not exists public.amsg2_tasks (
  id text primary key,
  user_id text not null,
  session_id text not null,
  character_id text not null,
  fire_at timestamptz not null,
  mode text not null default 'auto' check (mode in ('auto', 'prompted')),
  intent text not null default '',
  announce_mode text not null default 'silent'
    check (announce_mode in ('silent', 'chat_bubble')),
  status text not null default 'pending'
    check (status in ('pending', 'running', 'done', 'cancelled', 'failed')),
  attempts integer not null default 0 check (attempts >= 0),
  lease_until timestamptz,
  claim_token uuid,
  fire_authorized_at timestamptz,
  fire_pack_revision bigint not null check (fire_pack_revision > 0),
  result_note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.amsg2_tasks
  add column if not exists fire_authorized_at timestamptz;
alter table public.amsg2_tasks
  add column if not exists claim_token uuid;

create index if not exists amsg2_tasks_due_idx
  on public.amsg2_tasks (status, fire_at);
create index if not exists amsg2_tasks_user_session_idx
  on public.amsg2_tasks (user_id, session_id, created_at desc);
create index if not exists amsg2_tasks_active_session_idx
  on public.amsg2_tasks (user_id, session_id, fire_at)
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

-- A task may produce at most one durable outbox row, even if a worker retries
-- completion after a network timeout or an acknowledgement is lost.
create unique index if not exists amsg2_outbox_task_uidx
  on public.amsg2_outbox (task_id);

alter table public.amsg2_user_settings enable row level security;
alter table public.amsg2_fire_packs enable row level security;
alter table public.amsg2_provider_profiles enable row level security;
alter table public.amsg2_tasks enable row level security;
alter table public.amsg2_outbox enable row level security;

-- The app accesses these records only through the authenticated server gateway.
revoke all on public.amsg2_user_settings from anon, authenticated;
revoke all on public.amsg2_fire_packs from anon, authenticated;
revoke all on public.amsg2_provider_profiles from anon, authenticated;
revoke all on public.amsg2_tasks from anon, authenticated;
revoke all on public.amsg2_outbox from anon, authenticated;
grant all on public.amsg2_user_settings to service_role;
grant all on public.amsg2_fire_packs to service_role;
grant all on public.amsg2_provider_profiles to service_role;
grant all on public.amsg2_tasks to service_role;
grant all on public.amsg2_outbox to service_role;

-- Single-installation inbox: fetch rows not yet imported on this installation.
create or replace function public.amsg2_get_inbox(
  p_user_id text,
  p_session_ids text[],
  p_limit integer default 50
) returns table(
  id text,
  session_id text,
  task_id text,
  raw_text text,
  meta jsonb,
  created_at timestamptz
)
language sql
security definer
set search_path = ''
as $$
  select o.id, o.session_id, o.task_id, o.raw_text, o.meta, o.created_at
  from public.amsg2_outbox o
  where o.user_id = p_user_id
    and o.session_id = any(coalesce(p_session_ids, array[]::text[]))
    and o.consumed_at is null
  order by o.created_at asc, o.id asc
  limit greatest(1, least(coalesce(p_limit, 50), 100));
$$;

-- Mark rows imported only after the local IndexedDB write has completed.
create or replace function public.amsg2_ack_outbox(
  p_user_id text,
  p_ids text[]
) returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer := 0;
begin
  update public.amsg2_outbox
  set consumed_at = now()
  where user_id = p_user_id
    and id = any(coalesce(p_ids, array[]::text[]))
    and consumed_at is null;

  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke all on function public.amsg2_get_inbox(text,text[],integer) from public, anon, authenticated;
revoke all on function public.amsg2_ack_outbox(text,text[]) from public, anon, authenticated;
grant execute on function public.amsg2_get_inbox(text,text[],integer) to service_role;
grant execute on function public.amsg2_ack_outbox(text,text[]) to service_role;


-- Record user activity with server time and cancel scheduled/in-flight proactive
-- work for this session. The settings lock serializes this with worker authorize/complete.
create or replace function public.amsg2_record_user_activity(
  p_user_id text,
  p_session_id text
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_settings public.amsg2_user_settings;
  v_activity_at timestamptz;
begin
  select * into v_settings
  from public.amsg2_user_settings
  where user_id = p_user_id
  for update;

  if not found or v_settings.active_engine is distinct from 'amsg2' then
    return false;
  end if;

  v_activity_at := clock_timestamp();

  update public.amsg2_fire_packs
    set last_user_message_at = greatest(coalesce(last_user_message_at, v_activity_at), v_activity_at),
        updated_at = now()
    where user_id = p_user_id and session_id = p_session_id;

  update public.amsg2_tasks
    set status = 'cancelled',
        lease_until = null,
        claim_token = null,
        fire_authorized_at = null,
        result_note = 'Cancelled because the user sent a new message',
        updated_at = now()
    where user_id = p_user_id
      and session_id = p_session_id
      and status in ('pending', 'running');

  return true;
end;
$$;

revoke all on function public.amsg2_record_user_activity(text,text) from public, anon, authenticated;
grant execute on function public.amsg2_record_user_activity(text,text) to service_role;


-- Atomic AMSG2 task creation. The engine lock is checked server-side so a stale
-- client cannot enqueue into a disabled line.
create or replace function public.amsg2_create_task(
  p_id text,
  p_user_id text,
  p_session_id text,
  p_character_id text,
  p_fire_at timestamptz,
  p_intent text default '',
  p_announce_mode text default 'silent',
  p_mode text default 'auto'
) returns public.amsg2_tasks
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_settings public.amsg2_user_settings;
  v_pack public.amsg2_fire_packs;
  v_task public.amsg2_tasks;
begin
  select * into v_settings from public.amsg2_user_settings
    where user_id = p_user_id for update;
  if not found or v_settings.active_engine <> 'amsg2' then
    raise exception 'AMSG2 is not the active proactive engine';
  end if;

  select * into v_pack from public.amsg2_fire_packs
    where user_id = p_user_id and session_id = p_session_id;
  if not found or v_pack.character_id <> p_character_id then
    raise exception 'A current AMSG2 fire pack is required before scheduling';
  end if;
  -- A schedule must be created from a context pack synced during the current
  -- chat turn, not from an old pack left behind by a previous session visit.
  if v_pack.context_built_at < now() - interval '15 minutes' then
    raise exception 'The AMSG2 Fire Pack is stale; sync the latest chat context before scheduling';
  end if;

  if not exists (
    select 1 from public.amsg2_provider_profiles p
    where p.user_id = p_user_id
      and p.session_id = p_session_id
      and p.character_id = p_character_id
  ) then
    raise exception 'The current bound chat provider profile must sync before scheduling';
  end if;

  if p_fire_at < now() + interval '1 minute' then
    raise exception 'AMSG2 tasks must be scheduled at least one minute ahead';
  end if;

  if exists (
    select 1 from public.amsg2_outbox o
    where o.user_id = p_user_id
      and abs(extract(epoch from (o.created_at - p_fire_at))) < 3600
  ) or exists (
    select 1 from public.amsg2_tasks t
    where t.user_id = p_user_id
      and t.status in ('pending', 'running')
      and abs(extract(epoch from (t.fire_at - p_fire_at))) < 3600
  ) then
    raise exception 'AMSG2 requires at least 60 minutes between proactive messages';
  end if;

  if (
    (
      select count(*) from public.amsg2_outbox o
      join public.amsg2_fire_packs fp
        on fp.user_id = o.user_id and fp.session_id = o.session_id
      where o.user_id = p_user_id
        and o.session_id = p_session_id
        and fp.last_user_message_at is not null
        and o.created_at > fp.last_user_message_at
    ) + (
      select count(*) from public.amsg2_tasks t
      join public.amsg2_fire_packs fp
        on fp.user_id = t.user_id and fp.session_id = t.session_id
      where t.user_id = p_user_id
        and t.session_id = p_session_id
        and t.status in ('pending', 'running')
        and fp.last_user_message_at is not null
        and t.created_at > fp.last_user_message_at
    )
  ) >= coalesce(v_settings.max_consecutive_no_reply, 2) then
    raise exception 'AMSG2 consecutive unanswered message limit reached';
  end if;

  insert into public.amsg2_tasks (
    id, user_id, session_id, character_id, fire_at, mode, intent,
    announce_mode, fire_pack_revision
  ) values (
    p_id, p_user_id, p_session_id, p_character_id, p_fire_at,
    case when p_mode = 'prompted' then 'prompted' else 'auto' end,
    left(trim(coalesce(p_intent, '')), 300),
    case when p_announce_mode = 'chat_bubble' then 'chat_bubble' else 'silent' end,
    v_pack.revision
  ) returning * into v_task;

  return v_task;
end;
$$;

-- Claim only due AMSG2 work, atomically, and only while the server-side engine lock
-- remains on AMSG2. The runner must still re-check the lock immediately before LLM use.
create or replace function public.amsg2_claim_due_tasks(p_limit integer default 10)
returns setof public.amsg2_tasks
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_settings public.amsg2_user_settings;
  v_task public.amsg2_tasks;
  v_claimed integer := 0;
  v_limit integer := greatest(1, least(coalesce(p_limit, 10), 50));
begin
  -- Lock order is always user settings -> task, matching engine switching,
  -- completion, skip, and failure transitions. This closes the race where a
  -- worker could claim a task after a concurrent switch to the legacy engine.
  for v_settings in
    select s.* from public.amsg2_user_settings s
    where s.active_engine = 'amsg2'
      and exists (
        select 1 from public.amsg2_tasks t
        where t.user_id = s.user_id
          and (
            (t.status = 'pending' and t.fire_at <= now())
            or (t.status = 'running' and t.lease_until < now())
          )
      )
      -- A user may have only one live runner lease at a time. Expired leases
      -- remain reclaimable through the due-task condition above.
      and not exists (
        select 1 from public.amsg2_tasks active
        where active.user_id = s.user_id
          and active.status = 'running'
          and active.lease_until >= now()
      )
    order by s.user_id
    for update of s skip locked
  loop
    exit when v_claimed >= v_limit;

    select * into v_task
    from public.amsg2_tasks t
    where t.user_id = v_settings.user_id
      and (
        (t.status = 'pending' and t.fire_at <= now())
        or (t.status = 'running' and t.lease_until < now())
      )
      and not exists (
        select 1 from public.amsg2_tasks active
        where active.user_id = v_settings.user_id
          and active.status = 'running'
          and active.lease_until >= now()
      )
    order by t.fire_at
    for update skip locked
    limit 1;

    if found then
      update public.amsg2_tasks
        set status = 'running',
            attempts = attempts + 1,
            lease_until = now() + interval '5 minutes',
            claim_token = gen_random_uuid(),
            fire_authorized_at = null,
            updated_at = now()
        where id = v_task.id
        returning * into v_task;
      return next v_task;
      v_claimed := v_claimed + 1;
    end if;
  end loop;
  return;
end;
$$;

revoke all on function public.amsg2_create_task(text,text,text,text,timestamptz,text,text,text) from public, anon, authenticated;
revoke all on function public.amsg2_claim_due_tasks(integer) from public, anon, authenticated;
grant execute on function public.amsg2_create_task(text,text,text,text,timestamptz,text,text,text) to service_role;
grant execute on function public.amsg2_claim_due_tasks(integer) to service_role;


-- Complete a generated message and persist it to the AMSG2-only outbox in one
-- transaction. A notification/broadcast is deliberately not part of this function.
drop function if exists public.amsg2_complete_task(text,text,text);
create or replace function public.amsg2_complete_task(
  p_task_id text,
  p_claim_token uuid,
  p_raw_text text,
  p_outbox_id text
) returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_task public.amsg2_tasks;
  v_active text;
  v_settings public.amsg2_user_settings;
  v_existing public.amsg2_outbox;
  v_inserted_id text;
  v_last_user_message timestamptz;
  v_last_sent timestamptz;
begin
  select * into v_task from public.amsg2_tasks where id = p_task_id;
  if not found then return 'not_running'; end if;

  -- Lock order is user settings -> task, matching engine switches and avoiding deadlocks.
  select * into v_settings from public.amsg2_user_settings
    where user_id = v_task.user_id for update;
  v_active := v_settings.active_engine;

  select * into v_task from public.amsg2_tasks where id = p_task_id for update;
  if not found then return 'not_running'; end if;

  -- Idempotent recovery: if the outbox commit succeeded but the caller lost its
  -- response, a repeated completion confirms the already-persisted task result.
  if p_claim_token is null or v_task.claim_token is distinct from p_claim_token then
    return 'not_running';
  end if;
  if v_task.status = 'done' then
    select * into v_existing from public.amsg2_outbox where task_id = p_task_id;
    if found then return 'done'; end if;
    return 'not_running';
  end if;
  if v_task.status <> 'running' or v_task.lease_until is null or v_task.lease_until <= now() then
    return 'not_running';
  end if;
  if v_active is distinct from 'amsg2' then
    update public.amsg2_tasks
      set status = 'cancelled', lease_until = null, claim_token = null, fire_authorized_at = null,
          result_note = 'AMSG2 disabled before delivery', updated_at = now()
      where id = p_task_id;
    return 'cancelled';
  end if;

  -- The user may have sent a message while the model was generating. A reply
  -- newer than the authorization timestamp invalidates this proactive send.
  select last_user_message_at into v_last_user_message
  from public.amsg2_fire_packs
  where user_id = v_task.user_id and session_id = v_task.session_id;

  if v_task.fire_authorized_at is null
     or (v_last_user_message is not null and v_last_user_message >= v_task.fire_authorized_at) then
    update public.amsg2_tasks
      set status = 'cancelled', lease_until = null, claim_token = null, fire_authorized_at = null,
          result_note = 'Cancelled because the user replied during generation',
          updated_at = now()
      where id = p_task_id;
    return 'cancelled';
  end if;

  -- Recheck the account-wide interval in the same transaction that writes the
  -- outbox. This closes the gap between pre-generation authorization and commit.
  select max(created_at) into v_last_sent
  from public.amsg2_outbox
  where user_id = v_task.user_id;

  if v_last_sent is not null
     and v_last_sent > now() - make_interval(mins => v_settings.min_interval_minutes) then
    update public.amsg2_tasks
      set status = 'pending',
          fire_at = greatest(v_last_sent + make_interval(mins => v_settings.min_interval_minutes), now() + interval '1 minute'),
          attempts = greatest(0, attempts - 1),
          lease_until = null,
          claim_token = null,
          fire_authorized_at = null,
          result_note = 'Deferred by transactional minimum-interval check',
          updated_at = now()
      where id = p_task_id;
    return 'deferred';
  end if;

  if length(trim(coalesce(p_raw_text, ''))) = 0 then
    update public.amsg2_tasks
      set status = 'failed', lease_until = null, claim_token = null, fire_authorized_at = null,
          result_note = 'Empty generated message', updated_at = now()
      where id = p_task_id;
    return 'failed';
  end if;

  insert into public.amsg2_outbox (id, user_id, task_id, session_id, raw_text, meta)
  values (
    p_outbox_id, v_task.user_id, v_task.id, v_task.session_id,
    p_raw_text,
    jsonb_build_object(
      'engine', 'amsg2',
      'announce_mode', v_task.announce_mode,
      'character_id', v_task.character_id
    )
  )
  on conflict (task_id) do nothing
  returning id into v_inserted_id;

  if v_inserted_id is null then
    -- Another completion already persisted this task. Do not mistake an
    -- unrelated primary-key collision for a successful delivery.
    select * into v_existing from public.amsg2_outbox where task_id = p_task_id;
    if not found
       or v_existing.user_id <> v_task.user_id
       or v_existing.session_id <> v_task.session_id then
      raise exception 'AMSG2 outbox task identity conflict';
    end if;
  end if;

  update public.amsg2_tasks
    set status = 'done', lease_until = null, fire_authorized_at = null,
        result_note = 'generated and persisted to AMSG2 outbox', updated_at = now()
    where id = p_task_id;
  return 'done';
end;
$$;

-- Engine switching is a single server-side operation. Pending AMSG2 work is cancelled
-- when switching away; the legacy queue is not touched by this RPC.
create or replace function public.amsg2_set_active_engine(
  p_user_id text,
  p_engine text
) returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_engine text;
begin
  if p_engine not in ('legacy', 'amsg2') then
    raise exception 'Invalid proactive engine';
  end if;

  insert into public.amsg2_user_settings (user_id, active_engine)
  values (p_user_id, p_engine)
  on conflict (user_id) do update
    set active_engine = excluded.active_engine, updated_at = now()
  returning active_engine into v_engine;

  if v_engine = 'legacy' then
    update public.amsg2_tasks
      set status = 'cancelled', lease_until = null, claim_token = null, fire_authorized_at = null,
          result_note = 'AMSG2 disabled by engine switch', updated_at = now()
      where user_id = p_user_id and status in ('pending', 'running');
  end if;
  return v_engine;
end;
$$;

revoke all on function public.amsg2_complete_task(text,uuid,text,text) from public, anon, authenticated;
revoke all on function public.amsg2_set_active_engine(text,text) from public, anon, authenticated;
grant execute on function public.amsg2_complete_task(text,uuid,text,text) to service_role;
grant execute on function public.amsg2_set_active_engine(text,text) to service_role;


-- Store a new encrypted Fire Pack revision. The caller is the authenticated Next
-- server route; user_id is never accepted directly from an untrusted browser.
drop function if exists public.amsg2_put_fire_pack(text,text,text,jsonb,timestamptz);

create or replace function public.amsg2_put_fire_pack(
  p_user_id text,
  p_session_id text,
  p_character_id text,
  p_fire_pack jsonb,
  p_last_user_message_at timestamptz default null,
  p_context_built_at timestamptz default null
) returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_revision bigint;
  v_settings public.amsg2_user_settings;
  v_context_built_at timestamptz := coalesce(p_context_built_at, now());
begin
  select * into v_settings from public.amsg2_user_settings
    where user_id = p_user_id for update;
  if not found or v_settings.active_engine <> 'amsg2' then
    raise exception 'AMSG2 is not the active proactive engine';
  end if;

  if coalesce(p_fire_pack->>'v', '') <> '1'
     or coalesce(p_fire_pack->>'iv', '') = ''
     or coalesce(p_fire_pack->>'tag', '') = ''
     or coalesce(p_fire_pack->>'ct', '') = '' then
    raise exception 'Invalid encrypted AMSG2 Fire Pack envelope';
  end if;

  insert into public.amsg2_fire_packs (
    user_id, session_id, character_id, revision, fire_pack,
    last_user_message_at, context_built_at, updated_at
  ) values (
    p_user_id, p_session_id, p_character_id, 1, p_fire_pack,
    p_last_user_message_at, v_context_built_at, now()
  )
  on conflict (user_id, session_id) do update
    set character_id = excluded.character_id,
        revision = public.amsg2_fire_packs.revision + 1,
        fire_pack = excluded.fire_pack,
        last_user_message_at = case
          when excluded.last_user_message_at is null
            then public.amsg2_fire_packs.last_user_message_at
          when public.amsg2_fire_packs.last_user_message_at is null
            then excluded.last_user_message_at
          else greatest(
            excluded.last_user_message_at,
            public.amsg2_fire_packs.last_user_message_at
          )
        end,
        context_built_at = excluded.context_built_at,
        updated_at = now()
    where public.amsg2_fire_packs.context_built_at < excluded.context_built_at
  returning revision into v_revision;

  -- Equal or older timestamps are ignored; the client generates monotonic timestamps per session.
  if not found then
    select revision into v_revision
    from public.amsg2_fire_packs
    where user_id = p_user_id and session_id = p_session_id;
  end if;

  return v_revision;
end;
$$;

revoke all on function public.amsg2_put_fire_pack(text,text,text,jsonb,timestamptz,timestamptz) from public, anon, authenticated;
grant execute on function public.amsg2_put_fire_pack(text,text,text,jsonb,timestamptz,timestamptz) to service_role;


-- Rebuild the role's offline self-log from the AMSG2 outbox itself. Outbox rows
-- remain durable after client acknowledgement, so a later fire can remember what
-- the character already sent while the user was away. This never reads legacy data.
create or replace function public.amsg2_get_self_log(
  p_user_id text,
  p_session_id text,
  p_limit integer default 6
) returns table(raw_text text, created_at timestamptz)
language sql
security definer
set search_path = ''
as $$
  select o.raw_text, o.created_at
  from public.amsg2_outbox o
  where o.user_id = p_user_id
    and o.session_id = p_session_id
    and o.raw_text <> ''
  order by o.created_at desc
  limit greatest(1, least(coalesce(p_limit, 6), 6));
$$;

revoke all on function public.amsg2_get_self_log(text,text,integer) from public, anon, authenticated;
grant execute on function public.amsg2_get_self_log(text,text,integer) to service_role;


-- Store the encrypted provider profile independently from Fire Pack content.
-- The authenticated Next route supplies the account ID; no browser can write directly.
drop function if exists public.amsg2_put_provider_profile(text,text,text,jsonb);
create or replace function public.amsg2_put_provider_profile(
  p_user_id text,
  p_session_id text,
  p_character_id text,
  p_provider_profile jsonb,
  p_context_built_at timestamptz
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_settings public.amsg2_user_settings;
  v_fire_character text;
begin
  select * into v_settings from public.amsg2_user_settings
    where user_id = p_user_id for update;
  if not found or v_settings.active_engine <> 'amsg2' then
    raise exception 'AMSG2 is not the active proactive engine';
  end if;

  if p_context_built_at is null
     or p_context_built_at < now() - interval '15 minutes'
     or p_context_built_at > now() + interval '5 minutes' then
    raise exception 'Invalid AMSG2 provider profile context timestamp';
  end if;

  if coalesce(p_provider_profile->>'v', '') <> '1'
     or coalesce(p_provider_profile->>'iv', '') = ''
     or coalesce(p_provider_profile->>'tag', '') = ''
     or coalesce(p_provider_profile->>'ct', '') = '' then
    raise exception 'Invalid encrypted AMSG2 provider profile envelope';
  end if;

  select character_id into v_fire_character
  from public.amsg2_fire_packs
  where user_id = p_user_id and session_id = p_session_id;
  if not found or v_fire_character <> p_character_id then
    raise exception 'Provider profile must match the current Fire Pack character';
  end if;

  insert into public.amsg2_provider_profiles (
    user_id, session_id, character_id, provider_profile, context_built_at, updated_at
  ) values (
    p_user_id, p_session_id, p_character_id, p_provider_profile, p_context_built_at, now()
  )
  on conflict (user_id, session_id) do update
    set character_id = excluded.character_id,
        provider_profile = excluded.provider_profile,
        context_built_at = excluded.context_built_at,
        updated_at = now()
    where public.amsg2_provider_profiles.context_built_at < excluded.context_built_at;
  return true;
end;
$$;

revoke all on function public.amsg2_put_provider_profile(text,text,text,jsonb,timestamptz) from public, anon, authenticated;
grant execute on function public.amsg2_put_provider_profile(text,text,text,jsonb,timestamptz) to service_role;

revoke all on function public.amsg2_put_provider_profile(text,text,text,jsonb) from public, anon, authenticated;
grant execute on function public.amsg2_put_provider_profile(text,text,text,jsonb) to service_role;


-- Final pacing gate immediately before model generation. It rechecks the
-- latest user reply timestamp and last successful AMSG2 send, and defers safely
-- if another task/message means this task is not yet eligible.
drop function if exists public.amsg2_authorize_fire_task(text);
create or replace function public.amsg2_authorize_fire_task(p_task_id text, p_claim_token uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_task public.amsg2_tasks;
  v_settings public.amsg2_user_settings;
  v_last_sent timestamptz;
  v_last_user_message timestamptz;
  v_unanswered integer;
  v_next_fire timestamptz;
begin
  select * into v_task from public.amsg2_tasks where id = p_task_id;
  if not found then return 'not_running'; end if;

  select * into v_settings from public.amsg2_user_settings
    where user_id = v_task.user_id for update;
  select * into v_task from public.amsg2_tasks where id = p_task_id for update;

  if not found or v_task.status <> 'running'
     or p_claim_token is null
     or v_task.claim_token is distinct from p_claim_token
     or v_task.lease_until is null
     or v_task.lease_until <= now() then
    return 'not_running';
  end if;
  if v_settings.active_engine is distinct from 'amsg2' then
    update public.amsg2_tasks set status = 'cancelled', lease_until = null, claim_token = null,
      result_note = 'AMSG2 disabled before generation', updated_at = now()
      where id = p_task_id;
    return 'cancelled';
  end if;

  select max(created_at) into v_last_sent
  from public.amsg2_outbox
  where user_id = v_task.user_id;

  if v_last_sent is not null and v_last_sent > now() - make_interval(mins => v_settings.min_interval_minutes) then
    v_next_fire := v_last_sent + make_interval(mins => v_settings.min_interval_minutes);
    update public.amsg2_tasks
      set status = 'pending', fire_at = greatest(v_next_fire, now() + interval '1 minute'),
          attempts = greatest(0, attempts - 1), lease_until = null, claim_token = null, fire_authorized_at = null,
          result_note = 'Deferred by final minimum-interval check',
          updated_at = now()
      where id = p_task_id;
    return 'deferred';
  end if;

  select last_user_message_at into v_last_user_message
  from public.amsg2_fire_packs
  where user_id = v_task.user_id and session_id = v_task.session_id;

  if v_last_user_message is not null then
    select count(*)::integer into v_unanswered
    from public.amsg2_outbox
    where user_id = v_task.user_id
      and session_id = v_task.session_id
      and created_at > v_last_user_message;

    if v_unanswered >= v_settings.max_consecutive_no_reply then
      update public.amsg2_tasks
        set status = 'cancelled', lease_until = null, claim_token = null,
            result_note = 'Cancelled by final unanswered-message limit',
            updated_at = now()
        where id = p_task_id;
      return 'cancelled';
    end if;
  end if;

  update public.amsg2_tasks
    set fire_authorized_at = now(), updated_at = now()
    where id = p_task_id;

  return 'allowed';
end;
$$;

revoke all on function public.amsg2_authorize_fire_task(text,uuid) from public, anon, authenticated;
grant execute on function public.amsg2_authorize_fire_task(text,uuid) to service_role;


-- Failed executions are retried with bounded attempts; an expired running lease is
-- reclaimed by amsg2_claim_due_tasks. Terminal failures stay isolated to AMSG2.
drop function if exists public.amsg2_fail_task(text,text,integer);
create or replace function public.amsg2_fail_task(
  p_task_id text,
  p_claim_token uuid,
  p_error text,
  p_max_attempts integer default 3
) returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_task public.amsg2_tasks;
  v_active text;
begin
  select * into v_task from public.amsg2_tasks where id = p_task_id;
  if not found then return 'not_running'; end if;

  select active_engine into v_active from public.amsg2_user_settings
    where user_id = v_task.user_id for update;

  select * into v_task from public.amsg2_tasks where id = p_task_id for update;
  if not found or v_task.status <> 'running'
     or p_claim_token is null
     or v_task.claim_token is distinct from p_claim_token
     or v_task.lease_until is null
     or v_task.lease_until <= now() then
    return 'not_running';
  end if;
  if v_active is distinct from 'amsg2' then
    update public.amsg2_tasks set status = 'cancelled', lease_until = null, claim_token = null, fire_authorized_at = null,
      result_note = 'AMSG2 disabled during execution', updated_at = now()
      where id = p_task_id;
    return 'cancelled';
  end if;

  if v_task.attempts < greatest(1, least(coalesce(p_max_attempts, 3), 5)) then
    -- Back off transient provider/network failures instead of burning all
    -- attempts on consecutive one-minute runner ticks. Attempts are counted
    -- when claimed: 1m after attempt 1, 2m after attempt 2, capped at 15m.
    update public.amsg2_tasks
      set status = 'pending',
          fire_at = greatest(
            fire_at,
            now() + make_interval(mins => least(15, power(2, greatest(0, attempts - 1))::integer))
          ),
          lease_until = null,
          claim_token = null,
          fire_authorized_at = null,
          result_note = left(coalesce(p_error, 'runner failed'), 500),
          updated_at = now()
      where id = p_task_id;
    return 'retry';
  end if;

  update public.amsg2_tasks set status = 'failed', lease_until = null, claim_token = null, fire_authorized_at = null,
    result_note = left(coalesce(p_error, 'runner failed'), 500), updated_at = now()
    where id = p_task_id;
  return 'failed';
end;
$$;

revoke all on function public.amsg2_fail_task(text,uuid,text,integer) from public, anon, authenticated;
grant execute on function public.amsg2_fail_task(text,uuid,text,integer) to service_role;


-- AMSG2 auto mode may decide that no message is appropriate. Mark that task as
-- completed without creating an outbox row or touching the legacy delivery path.
drop function if exists public.amsg2_skip_task(text);
create or replace function public.amsg2_skip_task(p_task_id text, p_claim_token uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_task public.amsg2_tasks;
  v_active text;
begin
  select * into v_task from public.amsg2_tasks where id = p_task_id;
  if not found then return false; end if;
  select active_engine into v_active from public.amsg2_user_settings
    where user_id = v_task.user_id for update;
  select * into v_task from public.amsg2_tasks where id = p_task_id for update;
  if not found or v_task.status <> 'running'
     or p_claim_token is null
     or v_task.claim_token is distinct from p_claim_token
     or v_task.lease_until is null
     or v_task.lease_until <= now() then
    return false;
  end if;
  if v_active is distinct from 'amsg2' then
    update public.amsg2_tasks set status = 'cancelled', lease_until = null, claim_token = null, fire_authorized_at = null,
      result_note = 'AMSG2 disabled before skip completion', updated_at = now()
      where id = p_task_id;
    return false;
  end if;
  update public.amsg2_tasks set status = 'done', lease_until = null, fire_authorized_at = null,
    result_note = 'character chose not to send', updated_at = now()
    where id = p_task_id;
  return true;
end;
$$;

revoke all on function public.amsg2_skip_task(text,uuid) from public, anon, authenticated;
grant execute on function public.amsg2_skip_task(text,uuid) to service_role;
