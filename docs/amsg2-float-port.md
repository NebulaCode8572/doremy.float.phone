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
- The client fetches unconsumed AMSG2 outbox rows on app startup, foreground return, and
  Shell realtime reconnect.
- The client persists a message idempotently into the matching session before acking
  `consumed_at`. A failed local save must leave the row unconsumed for retry.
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
- The mode selector is a single-choice switch, not two independent enable toggles.

## Current implementation status

- Added the isolated AMSG2 table schema draft in `docs/amsg2-float-schema.sql`, including
  a server-side `active_engine` lock (`legacy` / `amsg2`).
- Added AMSG2-only TypeScript contracts in `lib/amsg2-types.ts`.
- Added `lib/amsg2-fire-pack.ts`: a runtime-neutral structured prompt pack and fire-time renderer with dynamic clock, elapsed-time, and task-instruction slots. It consumes messages from Float's existing prompt builder rather than rebuilding character/worldbook/memory rules in a parallel implementation.
- Added a local engine discriminator to `ProactiveMessageSettings`; old installations
  default to `legacy`.
- Added the first legacy-side guards: the old timed-wake tool, timed-wake bailout, idle
  reconnect bailout, and autonomous reservation path refuse to create legacy work when
  the selected engine is not `legacy`.
- Added a settings-panel selector showing the two independent lines. AMSG2 remains
  disabled in the UI until its isolated cloud API, fire runner, and inbox are deployed.
- The old legacy strategy choice (`scheduled` / `autonomous`) remains nested under the
  legacy line; it is not presented as the old-vs-new engine selector.
- Added isolated SQL RPC contracts for server-checked task creation (requires a current fire pack and active AMSG2 lock), atomic due-task claiming, transactional task completion plus AMSG2 outbox insertion, and switching the server-side engine lock. Switching to legacy cancels only pending/running AMSG2 tasks; it never touches legacy records.
- Added an authenticated `/api/amsg2/fire-pack` upload endpoint. It derives the account from Float's existing account session, validates session/character identity, encrypts the serialized pack with AES-256-GCM under an AMSG2-specific key-derivation domain, binds ciphertext to account+session with AAD, and stores only the encrypted envelope through a revision-incrementing RPC. The browser never receives the shared encryption key. This is server-side encryption in transit-to-storage, not a client-side crypto bridge; it is an intentional Float adaptation using the existing authenticated server boundary, and must not be described as SullyOS's client-side encryption implementation.
- The fire-pack helper is still not wired into the chat lifecycle. The normal prompt builder injects time context and other runtime sections before returning; integration must explicitly separate dynamic sections before treating its output as a reusable template.
- No production schema has been applied, no Edge Function has been deployed, and no
  AMSG2 tool is exposed yet. The AMSG2 engine must not be enabled until server-side
  mode enforcement and the independent fire/delivery path are complete.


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


## 2026-12-12 runner integration audit

- Verified that Float's shared provider adapter is `lib/llm-provider-adapter.ts`
  and the regular chat path invokes it through `sendLLMRequest` in
  `lib/chat-engine.ts`. That chat engine also contains client/runtime dependencies,
  so a server runner must use the provider adapter directly rather than importing
  the full chat engine.
- AMSG2 Fire Packs intentionally contain prompt messages but no `ApiConfig` or
  provider secret. Float's `ApiConfig` includes an API key and is part of local
  application settings; the server cannot safely assume it can read the currently
  selected provider from the Fire Pack.
- Therefore the runner must not guess a provider, silently fall back to a default,
  or put credentials into the Fire Pack. Before enabling generation, implement a
  separate AMSG2 provider-profile channel: accept the currently bound provider
  configuration over the authenticated app route, encrypt it server-side using a
  distinct AMSG2 key-derivation domain and account/session AAD, and store it in a
  separate table. Include the generation preset required by Float's adapter, but
  never include it in the prompt Fire Pack.
- The runner then decrypts that provider profile, constructs the request with
  `buildProviderRequest`, calls the provider, and parses with
  `parseProviderResponse`. It must re-check the engine lock before generation
  and before outbox completion.
- Audit correction: the renderer referenced the self-log helper before it was
  defined in the branch snapshot. The helper/type are now explicitly present in
  `lib/amsg2-fire-pack.ts`; verify this module in CI before further runner work.
- No provider profile, runner endpoint, cron, or production database migration has
  been deployed. AMSG2 remains disabled until those pieces and inbox acknowledgement
  are complete.
