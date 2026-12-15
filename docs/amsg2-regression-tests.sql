-- AMSG2 database contract regression tests.
-- Prerequisites:
--   1. Apply docs/amsg2-float-schema.sql to a disposable/local Supabase database.
--   2. Install pgTAP in the extensions schema: create extension if not exists pgtap with schema extensions;
-- Run this file as a database owner using the SQL editor or psql.
-- Every fixture is rolled back; this file does not touch production rows.
begin;

create temporary table amsg2_test_fixture (
  user_id text not null,
  session_id text not null,
  character_id text not null,
  task_id text not null,
  context_at timestamptz not null,
  first_claim_token uuid,
  second_claim_token uuid
) on commit drop;

insert into amsg2_test_fixture (user_id, session_id, character_id, task_id, context_at) values (
  'amsg2-test-' || gen_random_uuid()::text,
  'session-' || gen_random_uuid()::text,
  'character-' || gen_random_uuid()::text,
  'task-' || gen_random_uuid()::text,
  clock_timestamp()
);

select extensions.plan(47);

-- 1. All private AMSG2 tables must have RLS enabled.
select extensions.ok((
  select count(*) = 5
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public'
    and c.relname in (
      'amsg2_user_settings', 'amsg2_fire_packs', 'amsg2_provider_profiles',
      'amsg2_tasks', 'amsg2_outbox'
    )
    and c.relrowsecurity
), 'RLS is enabled on all five AMSG2 tables');

-- 2. The task outbox must enforce one durable message per task.
select extensions.ok((
  select exists (
    select 1 from pg_indexes
    where schemaname = 'public'
      and indexname = 'amsg2_outbox_task_uidx'
      and indexdef ilike '%unique%'
  )
), 'outbox has a unique task_id index');

-- 3. New accounts stay on the legacy engine until explicitly switched.
insert into public.amsg2_user_settings(user_id)
select user_id from amsg2_test_fixture;
select extensions.is(
  (select active_engine from public.amsg2_user_settings where user_id = (select user_id from amsg2_test_fixture)),
  'legacy'::text,
  'default engine is legacy'
);

-- 4. The legacy engine cannot create AMSG2 tasks.
select extensions.throws_ok(
  format(
    'select public.amsg2_create_task(%L, %L, %L, %L, now() + interval ''2 minutes'')',
    (select task_id from amsg2_test_fixture),
    (select user_id from amsg2_test_fixture),
    (select session_id from amsg2_test_fixture),
    (select character_id from amsg2_test_fixture)
  ),
  'P0001',
  'AMSG2 is not the active proactive engine',
  'legacy mode rejects AMSG2 scheduling'
);

select public.amsg2_set_active_engine((select user_id from amsg2_test_fixture), 'amsg2');

-- 5-8. Fire Pack revisions must be strictly monotonic.
select extensions.is(
  public.amsg2_put_fire_pack(
    (select user_id from amsg2_test_fixture),
    (select session_id from amsg2_test_fixture),
    (select character_id from amsg2_test_fixture),
    '{"v":"1","iv":"iv","tag":"tag","ct":"ciphertext"}'::jsonb,
    now() - interval '1 hour',
    (select context_at from amsg2_test_fixture)
  ),
  1::bigint,
  'first Fire Pack write creates revision 1'
);
select extensions.is(
  public.amsg2_put_fire_pack(
    (select user_id from amsg2_test_fixture),
    (select session_id from amsg2_test_fixture),
    (select character_id from amsg2_test_fixture),
    '{"v":"1","iv":"iv2","tag":"tag2","ct":"older"}'::jsonb,
    now() - interval '1 hour',
    (select context_at from amsg2_test_fixture)
  ),
  1::bigint,
  'equal-time Fire Pack write cannot overwrite the first write'
);
select extensions.is(
  public.amsg2_put_fire_pack(
    (select user_id from amsg2_test_fixture),
    (select session_id from amsg2_test_fixture),
    (select character_id from amsg2_test_fixture),
    '{"v":"1","iv":"iv3","tag":"tag3","ct":"stale"}'::jsonb,
    now() - interval '1 hour',
    (select context_at from amsg2_test_fixture) - interval '1 second'
  ),
  1::bigint,
  'older Fire Pack write is ignored'
);
select extensions.is(
  public.amsg2_put_fire_pack(
    (select user_id from amsg2_test_fixture),
    (select session_id from amsg2_test_fixture),
    (select character_id from amsg2_test_fixture),
    '{"v":"1","iv":"iv4","tag":"tag4","ct":"newer"}'::jsonb,
    now() - interval '1 hour',
    (select context_at from amsg2_test_fixture) + interval '1 second'
  ),
  2::bigint,
  'newer Fire Pack write increments revision'
);

-- 9-11. Provider profile writes share Fire Pack identity and timestamp fencing.
select extensions.ok(public.amsg2_put_provider_profile(
  (select user_id from amsg2_test_fixture),
  (select session_id from amsg2_test_fixture),
  (select character_id from amsg2_test_fixture),
  '{"v":"1","iv":"iv","tag":"tag","ct":"new-profile"}'::jsonb,
  (select context_at from amsg2_test_fixture) + interval '2 seconds'
), 'provider profile accepts a current encrypted envelope matching the Fire Pack');
select extensions.ok(public.amsg2_put_provider_profile(
  (select user_id from amsg2_test_fixture),
  (select session_id from amsg2_test_fixture),
  (select character_id from amsg2_test_fixture),
  '{"v":"1","iv":"iv2","tag":"tag2","ct":"stale-profile"}'::jsonb,
  (select context_at from amsg2_test_fixture) + interval '1 second'
), 'older provider profile write is safely ignored');
select extensions.is(
  (select provider_profile->>'ct' from public.amsg2_provider_profiles
   where user_id = (select user_id from amsg2_test_fixture)
     and session_id = (select session_id from amsg2_test_fixture)),
  'new-profile'::text,
  'stale provider profile cannot replace the latest API configuration'
);

-- 12. A recently updated row with an old context timestamp is still stale.
update public.amsg2_fire_packs
set context_built_at = now() - interval '16 minutes', updated_at = now()
where user_id = (select user_id from amsg2_test_fixture)
  and session_id = (select session_id from amsg2_test_fixture);
select extensions.throws_ok(
  format(
    'select public.amsg2_create_task(%L, %L, %L, %L, now() + interval ''2 minutes'')',
    'stale-' || (select task_id from amsg2_test_fixture),
    (select user_id from amsg2_test_fixture),
    (select session_id from amsg2_test_fixture),
    (select character_id from amsg2_test_fixture)
  ),
  'P0001',
  'The AMSG2 Fire Pack is stale; sync the latest chat context before scheduling',
  'task creation checks context_built_at rather than updated_at'
);

-- Restore a current Fire Pack and create a valid task.
update public.amsg2_fire_packs
set context_built_at = now(), updated_at = now(),
    last_user_message_at = now() - interval '1 hour'
where user_id = (select user_id from amsg2_test_fixture)
  and session_id = (select session_id from amsg2_test_fixture);

-- 13. A valid task can be created from a current Fire Pack and provider profile.
select extensions.is(
  (select (public.amsg2_create_task(
    (select task_id from amsg2_test_fixture),
    (select user_id from amsg2_test_fixture),
    (select session_id from amsg2_test_fixture),
    (select character_id from amsg2_test_fixture),
    now() + interval '2 minutes'
  )).id),
  (select task_id from amsg2_test_fixture),
  'valid AMSG2 task is created'
);

-- 14-15. Task creation cannot borrow another session's Fire Pack or change its character.
select extensions.throws_ok(
  format(
    'select public.amsg2_create_task(%L, %L, %L, %L, now() + interval ''2 minutes'')',
    'wrong-session-' || (select task_id from amsg2_test_fixture),
    (select user_id from amsg2_test_fixture),
    'unowned-session-' || gen_random_uuid()::text,
    (select character_id from amsg2_test_fixture)
  ),
  'P0001',
  'A current AMSG2 fire pack is required before scheduling',
  'task creation rejects a session without this account Fire Pack'
);
select extensions.throws_ok(
  format(
    'select public.amsg2_create_task(%L, %L, %L, %L, now() + interval ''2 minutes'')',
    'wrong-character-' || (select task_id from amsg2_test_fixture),
    (select user_id from amsg2_test_fixture),
    (select session_id from amsg2_test_fixture),
    'another-character-' || gen_random_uuid()::text
  ),
  'P0001',
  'A current AMSG2 fire pack is required before scheduling',
  'task creation rejects a character that does not own the current Fire Pack'
);

-- 16. A second task inside the account-wide 60-minute window is rejected.
select extensions.throws_ok(
  format(
    'select public.amsg2_create_task(%L, %L, %L, %L, now() + interval ''30 minutes'')',
    'too-soon-' || (select task_id from amsg2_test_fixture),
    (select user_id from amsg2_test_fixture),
    (select session_id from amsg2_test_fixture),
    (select character_id from amsg2_test_fixture)
  ),
  'P0001',
  'AMSG2 requires at least 60 minutes between proactive messages',
  'task creation enforces the one-hour minimum interval'
);

-- Make the task due and claim it.
update public.amsg2_tasks
set fire_at = now() - interval '1 minute'
where id = (select task_id from amsg2_test_fixture);

-- 17-18. Claim is atomic and increments attempts exactly once.
select extensions.is(
  (select count(*)::integer from public.amsg2_claim_due_tasks(1)),
  1,
  'one due task is claimed'
);
select extensions.is(
  (select attempts from public.amsg2_tasks where id = (select task_id from amsg2_test_fixture)),
  1,
  'claim increments attempts'
);
-- 19-24. Reclaimed leases rotate fencing tokens and reject stale worker mutations.
update amsg2_test_fixture set first_claim_token = (
  select claim_token from public.amsg2_tasks where id = (select task_id from amsg2_test_fixture)
);
select extensions.ok((select first_claim_token is not null from amsg2_test_fixture), 'claim creates a fencing token');

-- Expire the first lease and reclaim it. The new worker must receive a different token.
update public.amsg2_tasks set lease_until = now() - interval '1 second'
where id = (select task_id from amsg2_test_fixture);
select public.amsg2_claim_due_tasks(1);
update amsg2_test_fixture set second_claim_token = (
  select claim_token from public.amsg2_tasks where id = (select task_id from amsg2_test_fixture)
);
select extensions.ok((select second_claim_token is not null and second_claim_token <> first_claim_token from amsg2_test_fixture), 'reclaim rotates the fencing token');
select extensions.is(
  public.amsg2_authorize_fire_task((select task_id from amsg2_test_fixture), (select first_claim_token from amsg2_test_fixture)),
  'not_running'::text,
  'stale worker cannot authorize after lease reclaim'
);
select extensions.is(
  public.amsg2_fail_task((select task_id from amsg2_test_fixture), (select first_claim_token from amsg2_test_fixture), 'stale worker', 3),
  'not_running'::text,
  'stale worker cannot fail or mutate the reclaimed task'
);
select extensions.is(
  public.amsg2_complete_task((select task_id from amsg2_test_fixture), (select first_claim_token from amsg2_test_fixture), 'stale content', 'outbox-stale'),
  'not_running'::text,
  'stale worker cannot commit a generated message'
);
select extensions.is(
  public.amsg2_skip_task((select task_id from amsg2_test_fixture), (select first_claim_token from amsg2_test_fixture)),
  false,
  'stale worker cannot skip a reclaimed task'
);

-- 25. The current claim passes the final gate.
select extensions.is(
  public.amsg2_authorize_fire_task((select task_id from amsg2_test_fixture), (select second_claim_token from amsg2_test_fixture)),
  'allowed'::text,
  'current worker receives fire authorization'
);

-- 26. A user message arriving during generation cancels the send.
update public.amsg2_fire_packs
set last_user_message_at = clock_timestamp()
where user_id = (select user_id from amsg2_test_fixture)
  and session_id = (select session_id from amsg2_test_fixture);
select extensions.is(
  public.amsg2_complete_task((select task_id from amsg2_test_fixture), (select second_claim_token from amsg2_test_fixture), 'must not send', 'outbox-cancelled'),
  'cancelled'::text,
  'new user reply cancels generated proactive content'
);

-- 27. The cancelled task leaves no outbox row.
select extensions.is(
  (select count(*)::integer from public.amsg2_outbox where task_id = (select task_id from amsg2_test_fixture)),
  0,
  'cancelled task does not enter the outbox'
);

-- Create another task, then exercise successful and repeated completion.
update public.amsg2_fire_packs
set last_user_message_at = now() - interval '1 hour', context_built_at = now()
where user_id = (select user_id from amsg2_test_fixture)
  and session_id = (select session_id from amsg2_test_fixture);
update public.amsg2_tasks
set status = 'cancelled', lease_until = null, fire_authorized_at = null
where id = (select task_id from amsg2_test_fixture);

update amsg2_test_fixture set task_id = 'success-' || gen_random_uuid()::text;
select public.amsg2_create_task(
  (select task_id from amsg2_test_fixture),
  (select user_id from amsg2_test_fixture),
  (select session_id from amsg2_test_fixture),
  (select character_id from amsg2_test_fixture),
  now() + interval '2 minutes'
);
update public.amsg2_tasks set fire_at = now() - interval '1 minute'
where id = (select task_id from amsg2_test_fixture);
select public.amsg2_claim_due_tasks(1);
select extensions.is(
  public.amsg2_authorize_fire_task((select task_id from amsg2_test_fixture), (select claim_token from public.amsg2_tasks where id = (select task_id from amsg2_test_fixture))),
  'allowed'::text,
  'second eligible task receives fire authorization'
);

-- 28. Completion persists the message and marks the task done.
select extensions.is(
  public.amsg2_complete_task((select task_id from amsg2_test_fixture), (select claim_token from public.amsg2_tasks where id = (select task_id from amsg2_test_fixture)), 'hello from AMSG2', 'outbox-success'),
  'done'::text,
  'successful completion commits to AMSG2 outbox'
);

-- 29. A repeated completion is idempotent.
select extensions.is(
  public.amsg2_complete_task((select task_id from amsg2_test_fixture), (select claim_token from public.amsg2_tasks where id = (select task_id from amsg2_test_fixture)), 'duplicate body', 'outbox-duplicate'),
  'done'::text,
  'repeated completion confirms the existing durable result'
);

-- 30. The unique task index keeps exactly one outbox row.
select extensions.is(
  (select count(*)::integer from public.amsg2_outbox where task_id = (select task_id from amsg2_test_fixture)),
  1,
  'repeated completion creates no duplicate outbox row'
);

-- 31. Engine switch cancels pending/running AMSG2 work without touching outbox.
insert into public.amsg2_tasks (
  id, user_id, session_id, character_id, fire_at, fire_pack_revision
) values (
  'pending-switch-' || gen_random_uuid()::text,
  (select user_id from amsg2_test_fixture),
  (select session_id from amsg2_test_fixture),
  (select character_id from amsg2_test_fixture),
  now() + interval '2 hours',
  2
);
select public.amsg2_set_active_engine((select user_id from amsg2_test_fixture), 'legacy');
select extensions.is(
  (select status from public.amsg2_tasks where id like 'pending-switch-%' and user_id = (select user_id from amsg2_test_fixture) order by created_at desc limit 1),
  'cancelled'::text,
  'switching to legacy cancels pending AMSG2 tasks'
);

-- 32. Legacy switching does not delete the already committed AMSG2 outbox row.
select extensions.is(
  (select count(*)::integer from public.amsg2_outbox where user_id = (select user_id from amsg2_test_fixture)),
  1,
  'engine switch preserves durable AMSG2 outbox history'
);

-- 33. The configured defaults preserve no daily cap and a 60-minute minimum.
select extensions.ok((
  select daily_limit = 0 and min_interval_minutes >= 60
  from public.amsg2_user_settings
  where user_id = (select user_id from amsg2_test_fixture)
), 'settings enforce no daily cap and at least a one-hour interval');

-- 34-39. Single-installation inbox import and acknowledgement.
select extensions.is(
  (select count(*)::integer from public.amsg2_get_inbox(
    (select user_id from amsg2_test_fixture),
    array[(select session_id from amsg2_test_fixture)], 50
  )), 1, 'the installation fetches its unconsumed proactive message'
);
select extensions.is(
  (select count(*)::integer from public.amsg2_get_inbox(
    (select user_id from amsg2_test_fixture),
    array['unowned-session-' || gen_random_uuid()::text], 50
  )), 0, 'inbox does not leak messages into an unrelated session'
);
select extensions.is(
  public.amsg2_ack_outbox(
    (select user_id from amsg2_test_fixture),
    array['outbox-success']
  ), 1, 'message is acknowledged after local persistence'
);
select extensions.is(
  (select count(*)::integer from public.amsg2_get_inbox(
    (select user_id from amsg2_test_fixture),
    array[(select session_id from amsg2_test_fixture)], 50
  )), 0, 'acknowledged message is no longer returned'
);
select extensions.is(
  public.amsg2_ack_outbox(
    (select user_id from amsg2_test_fixture),
    array['outbox-success']
  ), 0, 'repeated acknowledgement is idempotent'
);
select extensions.is(
  public.amsg2_ack_outbox(
    'another-account-' || gen_random_uuid()::text,
    array['outbox-success']
  ), 0, 'another account cannot acknowledge this outbox row'
);

-- 41-43. Transient runner failures back off instead of retrying on every cron tick.
update amsg2_test_fixture set task_id = 'retry-' || gen_random_uuid()::text;
select public.amsg2_create_task(
  (select task_id from amsg2_test_fixture),
  (select user_id from amsg2_test_fixture),
  (select session_id from amsg2_test_fixture),
  (select character_id from amsg2_test_fixture),
  now() + interval '2 hours'
);
update public.amsg2_tasks set fire_at = now() - interval '1 minute'
where id = (select task_id from amsg2_test_fixture);
select public.amsg2_claim_due_tasks(1);
select extensions.is(
  public.amsg2_fail_task(
    (select task_id from amsg2_test_fixture),
    (select claim_token from public.amsg2_tasks where id = (select task_id from amsg2_test_fixture)),
    'temporary provider outage',
    3
  ),
  'retry'::text,
  'transient provider failure is retryable'
);
select extensions.is(
  (select status from public.amsg2_tasks where id = (select task_id from amsg2_test_fixture)),
  'pending'::text,
  'retry returns the task to pending'
);
select extensions.ok(
  (select fire_at > now() + interval '45 seconds'
   from public.amsg2_tasks where id = (select task_id from amsg2_test_fixture)),
  'first retry is delayed by exponential backoff rather than immediately due'
);

-- 44-47. A user reply cancels this session's AMSG2 work.
select public.amsg2_set_active_engine((select user_id from amsg2_test_fixture), 'amsg2');
update public.amsg2_fire_packs
set last_user_message_at = now() - interval '2 hours'
where user_id = (select user_id from amsg2_test_fixture)
  and session_id = (select session_id from amsg2_test_fixture);
insert into public.amsg2_tasks (
  id, user_id, session_id, character_id, fire_at, fire_pack_revision
) values (
  'activity-cancel-' || gen_random_uuid()::text,
  (select user_id from amsg2_test_fixture),
  (select session_id from amsg2_test_fixture),
  (select character_id from amsg2_test_fixture),
  now() + interval '2 hours',
  2
);
select extensions.is(
  public.amsg2_record_user_activity(
    (select user_id from amsg2_test_fixture),
    (select session_id from amsg2_test_fixture)
  ),
  true,
  'server records user activity for the active AMSG2 account'
);
select extensions.is(
  (select status from public.amsg2_tasks
   where id like 'activity-cancel-%'
     and user_id = (select user_id from amsg2_test_fixture)
   order by created_at desc limit 1),
  'cancelled'::text,
  'user activity cancels pending tasks in the matching session'
);
select extensions.ok((
  select last_user_message_at > now() - interval '1 minute'
  from public.amsg2_fire_packs
  where user_id = (select user_id from amsg2_test_fixture)
    and session_id = (select session_id from amsg2_test_fixture)
), 'user activity timestamp uses recent server time');
select extensions.is(
  public.amsg2_record_user_activity(
    'another-account-' || gen_random_uuid()::text,
    (select session_id from amsg2_test_fixture)
  ),
  false,
  'user activity cannot affect a different account'
);
select public.amsg2_set_active_engine((select user_id from amsg2_test_fixture), 'legacy');

select * from extensions.finish();
rollback;
