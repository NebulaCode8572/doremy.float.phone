# Float AMSG2 port plan (SullyOS reference)

This document is the implementation contract for the isolated AMSG2 line. The reference
is SullyOS AMSG2 source, especially:

- `utils/amsgFirePack.ts`: versioned fire_pack, template slots, render-at-fire.
- `utils/activeMsgClient.ts`: `buildFirePack`, `putClientStateOrThrow`,
  `scheduleCharacterTask`, and the per-chat state sync path.
- `worker/amsg/src/index.ts`: `onBeforeFire` reads the latest shared fire_pack,
  renders the task instruction at fire time, and runs the generation lifecycle.

## Non-negotiable separation

- Legacy Float remains on `push_jobs`, `push_outbox`, `timed_task`, and the existing
  `稍后主动联系` tool. Do not rename or repurpose those records.
- AMSG2 uses only `amsg2_fire_packs`, `amsg2_tasks`, and `amsg2_outbox`.
- AMSG2 tasks use the `amsg2:` identity namespace and a dedicated Edge Function/runner.
- Never mirror an AMSG2 task into `push_jobs` as a shortcut. That would invalidate
  independent testing and provenance.
- Only one line can be active. The client must gate tool exposure and invocation; the
  cloud create and fire paths must also check the active line to prevent stale clients
  or already-queued tasks from crossing the switch.

## Fire-pack lifecycle

1. While the character is chatting, the client builds a versioned context pack from the
   current character configuration, prompt/worldbook context, and recent chat history.
2. The client sends the pack through Float's authenticated app-server endpoint. The server
   encrypts it with the AMSG2-specific AES-GCM key domain before writing ciphertext to
   `amsg2_fire_packs`; the response confirms the stored revision. The browser never gets
   the storage key. This is server-side encryption, distinct from SullyOS client crypto.
3. The client refreshes the pack after each relevant chat turn while AMSG2 is active.
4. When the character schedules a message, the client creates an AMSG2 task only after
   the pack upload has succeeded. The task stores the pack revision as an audit hint,
   but the runner reads the latest pack for that session when it fires.
5. The task carries its own intent and `announce_mode` (`silent` or `chat_bubble`).
   It does not contain a frozen provider request or a copy of the whole prompt.
6. At fire time, the runner adds the task intent and current time to the latest pack,
   invokes the model, and records the result. A silent/no-send decision produces no
   chat bubble; a `chat_bubble` announcement is ordinary assistant text, not a UI banner.

## Delivery lifecycle

- The runner writes the generated text to `amsg2_outbox` before attempting notification.
- Notification is a wake-up hint only; it is not the message transport or source of truth.
- The client fetches AMSG2 outbox rows on app startup, foreground return, and Shell
  realtime reconnect, scoped to the sessions present on that installation.
- Each installation keeps a stable UUID and has independent acknowledgement rows in
  `amsg2_outbox_device_acks`. Acknowledging on one device must never hide the message
  from another device that has not imported it yet.
- The client waits for the parsed message writes to finish in IndexedDB before recording
  the per-device acknowledgement. A failed local save remains available for retry.
- The legacy `consumed_at` column is retained for compatibility/inspection but is not
  used as the AMSG2 delivery gate.
- Legacy outbox rows are never returned by AMSG2 endpoints, and vice versa.

## User-selected pacing

- No daily cap.
- At least one hour between AMSG2 sends.
- Keep the unanswered-consecutive protection at two by default.
- Apply the same gate at task creation and immediately before generation. A stale
  task cannot bypass a later settings change.

## User-facing behavior

- Legacy retains its existing `稍后主动联系` tool and visible status banner.
- AMSG2 has a distinct tool name and task records.
- AMSG2 defaults to `silent`; the character may choose `chat_bubble` to say naturally
  how long it expects before contacting the user. It must never emit the legacy banner.
- There is no new old/new engine selector in the UI. Supabase `active_engine` is the single authoritative switch, so the legacy and AMSG2 pathways cannot both be active.

## Current implementation status

- Added the isolated AMSG2 table schema draft in `docs/amsg2-float-schema.sql`, including
  a server-side `active_engine` lock (`legacy` / `amsg2`).
- Added AMSG2-only TypeScript contracts in `lib/amsg2-types.ts`.
- Added `lib/amsg2-fire-pack.ts`: a runtime-neutral structured prompt pack and fire-time renderer with dynamic clock, elapsed-time, and task-instruction slots. It consumes messages from Float's existing prompt builder rather than rebuilding character/worldbook/memory rules in a parallel implementation.
- The local engine discriminator is only a cache of the server-owned `amsg2_user_settings.active_engine`; old installations and missing schema default safely to `legacy`.
- Added the first legacy-side guards: the old timed-wake tool, timed-wake bailout, idle
  reconnect bailout, and autonomous reservation path refuse to create legacy work when
  the selected engine is not `legacy`.
- The existing settings panel keeps only the legacy strategy choice (`scheduled` / `autonomous`). There is no AMSG2 engine selector in the UI; the exclusive old/new engine choice is controlled server-side in Supabase.
- Added isolated SQL RPC contracts for server-checked task creation (requires a current fire pack and active AMSG2 lock), atomic due-task claiming, transactional task completion plus AMSG2 outbox insertion, and switching the server-side engine lock. Switching to legacy cancels only pending/running AMSG2 tasks; it never touches legacy records.
- Added an authenticated `/api/amsg2/fire-pack` upload endpoint. It derives the account from Float's existing account session, validates session/character identity, encrypts the serialized pack with AES-256-GCM under an AMSG2-specific key-derivation domain, binds ciphertext to account+session with AAD, and stores only the encrypted envelope through a revision-incrementing RPC. The browser never receives the shared encryption key. This is server-side encryption in transit-to-storage, not a client-side crypto bridge; it is an intentional Float adaptation using the existing authenticated server boundary, and must not be described as SullyOS's client-side encryption implementation.
- The Fire Pack is wired into the normal 1:1 chat lifecycle. Each successful relevant turn syncs the prompt built by Float's normal prompt assembler; AMSG2 scheduling is blocked if the current turn's Fire Pack or provider-profile sync fails.
- No production schema has been applied and no runner/cron has been deployed. The AMSG2 tool and isolated fire/delivery code exist on this feature branch, but the engine must remain on legacy until the migration, deployment, secret, scheduler, and device checks are complete.


## 2026-12-12 continuity parity update

- Added the AMSG2 renderer's optional per-session self-log input, following SullyOS's
  `self_log` concept: messages successfully sent while the user is away can be
  reintroduced as assistant history on the next fire.
- The renderer keeps the latest six non-empty entries (2,000 characters each) and
  inserts them immediately before the AMSG2 task instruction, so the current task
  instruction remains the final system directive.
- This is a renderer-side contract only. The cloud runner still needs to persist,
  load, and append successful AMSG2 sends to a durable self log. It is not wired
  to the outbox yet and must not mirror content into legacy push tables.

- Durable continuity source: `amsg2_get_self_log` reads the latest six AMSG2 outbox
  rows for the same user/session. Acknowledging an outbox item does not erase it,
  so the runner can avoid repeating its own prior messages. The query is isolated
  from all legacy push tables.


## 2026-12-14 shared provider profile integration

- Verified that Float resolves the exact current chat API and preset in
  `buildChatPromptMessages` via the normal binding cascade:
  global defaults → app defaults → character defaults → character app override.
- Verified the adapter exports `buildProviderRequest` and
  `parseProviderResponse`. The future runner must call this adapter directly and
  must not import the browser-dependent chat engine.
- Added an authenticated `/api/amsg2/provider-profile` route and a separate
  `amsg2_provider_profiles` storage contract. During a normal 1:1 chat turn, the
  client reuses the exact `ApiConfig` and `PresetConfig` returned by
  `buildChatPromptMessages`; it sends provider credentials/model/base URL and
  generation sampling parameters. No second user-facing API configuration is needed.
- Provider credentials are encrypted server-side with AES-256-GCM under a distinct
  AMSG2 provider-profile derivation domain and account/session AAD. The encrypted
  profile is stored separately from Fire Pack. The task-creation RPC refuses to
  schedule unless the matching account/session/character provider profile exists.
- This is the sync/storage path only. The runner still needs to read/decrypt the
  profile, invoke the adapter, apply provider-specific response handling, and re-check
  the engine lock. No production schema has been applied and no runner, cron, or inbox
  acknowledgement has been deployed. AMSG2 remains disabled.


## 2026-12-14 AMSG2 execution and delivery path

- Added an independent `安排主动联系2.0` internal tool. The legacy `稍后主动联系` capability is hidden while the AMSG2 engine is selected; the new capability is hidden while legacy is selected. The new tool writes only to the AMSG2 task RPC and does not create the legacy in-chat reservation banner.
- Task modes now follow SullyOS's `auto` / `prompted` distinction. Auto mode may return the private `[[AMSG2_SKIP]]` sentinel when no suitable contact exists; the runner marks the task complete without creating a message or outbox row.
- The Fire Pack and provider profile now sync together from the exact normal chat prompt/API binding on 1:1 chat turns. The Fire Pack carries the latest user-message timestamp so server-side pacing can count sent and pending self-scheduled tasks.
- Added a separate Next.js runner endpoint at `POST /api/amsg2/runner`. It requires `AMSG2_RUNNER_SECRET`, claims one due task per tick with a five-minute lease, reads/decrypts the latest Fire Pack and provider profile, calls Float's shared `buildProviderRequest` / `parseProviderResponse` adapter, then atomically writes to `amsg2_outbox`. Failed tasks retry up to three claims; expired leases can be reclaimed. It re-checks the engine before generation and again in the completion RPC.
- Added a separate authenticated `GET/POST /api/amsg2/inbox` pull/ack route and idempotent client consumer. The consumer runs on app startup, foreground return, and push wake-up; messages are parsed into the normal chat store using an AMSG2-specific response batch ID. A wake-up notification is sent only after the outbox commit.
- Server-side scheduling enforces a one-hour minimum gap, unlimited daily count, and the two-unanswered-message limit. Multiple future tasks are allowed; there is no single-pending-task-per-session constraint.
- Operational setup still remains: apply the SQL as a reviewed migration, set `AMSG2_RUNNER_SECRET`, schedule the runner endpoint (for example once per minute), and perform end-to-end device tests. No production database or cron has been changed; the AMSG2 engine switch remains unavailable until deployment and verification.
- Added authenticated read-only `GET /api/amsg2/engine`. Before a normal private-chat turn, the client refreshes its local capability-filter cache from Supabase; changing the exclusive engine remains a backend-only operation. The SQL switch RPC cancels only pending/running AMSG2 tasks when returning to legacy.


## 2026-12-14 fresh-context scheduling gate

- The normal chat turn now records whether both the current Fire Pack and provider
  profile uploads succeeded. The AMSG2 scheduling tool refuses to create a task when
  either upload failed, rather than merely logging a warning and silently using stale
  context.
- The SQL task-creation RPC independently rejects Fire Packs older than 15 minutes.
  This server-side freshness check protects against stale clients and direct API calls;
  a successful current chat turn refreshes the pack before the model can schedule.
- This remains a draft migration change until the SQL is applied to the user's Supabase
  project.


## 2026-12-14 multi-device inbox isolation

- The AMSG2 inbox pull now includes the chat session IDs present on the current device.
  The server filters only to those sessions, so an unrecognized session on one device
  is not acknowledged or allowed to occupy the first page and starve messages belonging
  to sessions available on that device. Another device with the matching chat can still
  pull and acknowledge its own rows.


## 2026-12-14 claim/engine-switch race protection

- The SQL claim RPC now locks the per-user engine setting before locking a due task,
  using the same lock order as engine switching and task completion/skip/failure.
- Claiming and switching away from AMSG2 therefore serialize: if the switch wins,
  the task is cancelled and cannot be claimed; if the claim wins, the switch waits
  and then cancels the claimed task. Completion still independently checks the
  active engine before writing to the AMSG2 outbox.
- The claim query only locks settings rows that currently have due work, avoiding
  unnecessary locks on idle AMSG2 accounts.
- This is a draft SQL migration update; it has not been executed against Supabase.

## 2026-12-14 outbox completion idempotency

- Added a unique constraint on amsg2_outbox.task_id, ensuring one task can create at most one durable proactive message.
- The completion RPC now treats a repeated call for an already-completed task as success only when its AMSG2 outbox row exists.
- A primary-key collision involving a different task is no longer silently treated as successful delivery; task identity is checked before a pre-existing task row can be accepted.
- This is part of the SQL migration draft and must be applied together with the rest of the schema before production use.

## 2026-12-14 AMSG2 wake notification routing

- AMSG2 wake notifications now carry the originating chat session ID through the shared push service. Android shell notifications can therefore open the exact conversation instead of landing on the home screen.
- Web Push payloads also include the session ID, and the AMSG2 runner uses the app's chat deep link as the notification destination.
- This improves notification routing, but does not turn Supabase Realtime broadcasts into an offline message queue. The durable AMSG2 outbox remains the source of truth; the client imports it on app startup, foreground return, or a push wake event.
- The runner still requires an external once-per-minute scheduler and AMSG2_RUNNER_SECRET. Until that scheduler is configured and the migration is applied, scheduled tasks will not execute independently of the app.


## Database regression test suite

- `docs/amsg2-regression-tests.sql` contains 30 transactional pgTAP assertions covering default legacy mode, encrypted envelope checks, strictly increasing Fire Pack revisions, stale-context rejection, task creation pacing, due-task claiming, final authorization, cancellation after a user reply, idempotent outbox completion, and engine-switch cancellation.

- Runner leases use a per-claim UUID fencing token. Reclaim rotates the token; authorize, complete, skip, and fail RPCs reject stale tokens and expired leases, so a delayed worker cannot mutate a newer attempt.
- Run only against a disposable/local database after applying `docs/amsg2-float-schema.sql` and installing pgTAP in the `extensions` schema. The test opens a transaction and rolls it back; it does not require production fixture data.
- This is a prepared test suite, not an executed test result. The AMSG2 schema has not been applied to the connected production project, so no database assertions have been run there.

## Server-owned engine selection

- The AMSG2/legacy switch is read from `amsg2_user_settings.active_engine` by the authenticated `GET /api/amsg2/engine` endpoint before normal chat prompt capabilities are assembled. The browser's local setting is only a synchronous cache; it is not authoritative.
- The existing legacy mode controls remain as they were. There is no new AMSG2 engine selector in the settings UI; switching the engine is a backend/Supabase operation.
- If the AMSG2 settings table has not been migrated yet, the engine lookup safely defaults to `legacy`. Other lookup failures do not silently change the database state.
- After the migration, an administrator can switch one account from the Supabase SQL editor with `select public.amsg2_set_active_engine('<ACCOUNT_ID>', 'amsg2');`; switch back with the same function and `'legacy'`. Replace the placeholder with the authenticated Float account ID. Keep the engine on `legacy` until the app deployment, runner secret, and once-per-minute cron are all verified.

## 2026-12-14 final fire-time pacing and per-user serialization

- The claim RPC now refuses to claim another task for a user while that user
  already has a non-expired running lease. This prevents overlapping runner
  invocations from generating multiple messages concurrently for the same user.
- Added `amsg2_authorize_fire_task`, called after claim and immediately before
  loading the provider profile/generating. It rechecks the latest successful
  AMSG2 send against the configured minimum interval. If the interval has not
  elapsed, the task is returned to pending and deferred until the earliest
  eligible time.
- The same final gate rechecks the latest Fire Pack user-reply timestamp and
  unanswered AMSG2 outbox count. A task that would exceed the configured
  consecutive-unanswered limit is cancelled rather than repeatedly deferred.
- Fire Pack writes carry their client-side build timestamp. The database ignores a delayed older sync instead of allowing it to overwrite newer prompt context, and a sync without a user timestamp cannot erase the last known user-message time.
- Each successful fire authorization stamps `fire_authorized_at`. The completion
  transaction checks that no newer user message arrived during model generation and
  rechecks the account-wide one-hour interval before inserting the outbox row. A
  newly received user message cancels that generated proactive send; an interval
  conflict returns the task to pending without counting as a failed attempt.
- The completion RPC now returns explicit `done`, `deferred`, or `cancelled`
  states so the runner only sends a wake-up notification after a durable outbox
  commit. All AMSG2 SECURITY DEFINER functions use an empty search path and
  schema-qualified application tables.
- These are SQL migration draft changes; they are not active until the schema
  migration is reviewed and applied to Supabase.


## 2026-12-14 durable inbox and multi-device delivery

- AMSG2 inbox imports use an opt-in `plainTextOnly + awaitPersistence` path. Each
  outbox row becomes one stable-ID assistant bubble, written through Float's
  `pushChatMessageAndPersist` path before the ACK is queued. Replaying after a failed
  ACK or IndexedDB write re-persists the same ID without replaying rich-action side effects.
- The inbox consumer requests sessions in bounded batches of 50, avoiding the former
  first-100-session cutoff. ACK requests are also sent in batches of at most 50.
- Added `amsg2_outbox_device_acks`, plus the service-role-only
  `amsg2_get_inbox_for_device` and `amsg2_ack_outbox_for_device` RPCs. The account ID
  is always derived from the authenticated server session; the client-supplied UUID
  identifies only the installation.
- The regression suite now plans 42 assertions, including two-device visibility,
  per-device acknowledgement isolation, idempotent ACK, account isolation, invalid
  device identifier rejection, and server-timestamped user-reply cancellation.
- This remains feature-branch code. The SQL migration has not been applied to production,
  and device/offline behavior still requires local Supabase and real-device validation.


## 2026-12-14 cross-device user activity cancellation

- Added authenticated `POST /api/amsg2/activity`. It derives the account from the
  server session and records the activity timestamp using database server time.
- The `amsg2_record_user_activity` RPC locks the account settings row, advances the
  matching Fire Pack's `last_user_message_at`, and cancels pending/running AMSG2 tasks
  for that session. This uses the same settings-first lock order as worker transitions.
- Normal 1:1 chat invokes this endpoint when the current turn contains a user message.
  A failure blocks AMSG2 scheduling for that turn; the Fire Pack update remains an
  additional guard, not the only signal that a user replied.
- Fire Pack upserts now preserve the greatest known user-activity timestamp, so a
  client clock that is behind the server cannot roll the cancellation timestamp back.
