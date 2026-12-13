# Tasks — remi-mvp

Small, testable steps. Order front-loads scaffolding, the DB schema, and the
**pure core + unit tests**, then the adapters, then the edges, and finishes with
the signed local simulator — so the whole flow is verifiable before any Meta
setup. Each task names the requirement(s) it satisfies (e.g. **R3.3**) and the
check that proves it done. Do tasks in order; each builds on the last.

Legend: every task ends with **Verify:** the concrete check (a passing test, a
command, or an observable output).

---

## Phase 0 — Project scaffold

- [ ] **0.1 Initialise Next.js (App Router, TS strict).** Create the project,
  enable `strict` and `noUncheckedIndexedAccess` in `tsconfig`, add the
  `src/{core,services,adapters,lib}` + `app/api` tree from `structure.md`.
  **Verify:** `tsc --noEmit` passes on an empty tree; `next build` succeeds.

- [ ] **0.2 Add tooling.** Vitest, Zod, Drizzle + `drizzle-kit`,
  `@google/genai`, `@upstash/qstash`. Add npm scripts: `test`, `typecheck`,
  `db:generate`, `db:migrate`, `simulate`.
  **Verify:** `npm test` runs (0 tests) and `npm run typecheck` passes.

- [ ] **0.3 Env module (`src/lib/env.ts`).** Zod-validated env with every key
  from `tech.md`; `GEMINI_MODEL` defaults to `gemini-flash-lite-latest`;
  `USER_TZ` defaults to `America/Phoenix`; `DEFAULT_REMINDER_TIME` 09:00;
  `MAX_TEMPLATES_PER_DAY` 15. Missing required keys throw at startup with a
  clear message. **(R1.7)**
  **Verify:** unit test — valid env parses; a missing required key throws a
  named error.

- [ ] **0.4 Logger (`src/lib/logger.ts`).** Structured JSON lines with a
  correlation id; never logs secrets. **(R9.3)**
  **Verify:** unit test asserts shape and that a value tagged secret is redacted.

- [ ] **0.5 `.env.example` + skeleton `SETUP.md`.** List every env var with a
  one-line description. `SETUP.md` gets section stubs (filled in Phase 9).
  **Verify:** `.env.example` contains all keys referenced by `env.ts`
  (test greps keys).

## Phase 1 — Database

- [ ] **1.1 Drizzle schema (`src/adapters/db/schema.ts`).** `tasks`, `messages`,
  `sends`, `notes`, `state` exactly per design §3, including the UNIQUE
  `sends.dedupe_key`, UNIQUE `messages.wa_message_id`, and the `(status,
  remind_at)` / `(status, due_at)` indexes.
  **Verify:** `db:generate` produces a migration; `tsc` passes.

- [ ] **1.2 Full-text columns + GIN indexes.** Generated `tsvector` over
  `tasks(title,notes)`, `messages(body)`, `notes(text)` with GIN indexes, as a
  committed SQL migration. **(R7.4)**
  **Verify:** migration applies on a local/throwaway Postgres; a hand SQL query
  returns a row for a seeded keyword.

- [ ] **1.3 Query functions (`src/adapters/db/queries.ts`).** Typed functions:
  insert/dedupe message, upsert state key, task CRUD, select pending tasks for
  tick, open-task snapshot (≤30 nearest-due), recent messages (6h/10), recent
  notes (20), full-text search across tasks+messages+notes, insert-send
  on-conflict-do-nothing.
  **Verify:** integration test against local Postgres for each function
  (insert → read back; on-conflict insert returns "skipped").

## Phase 2 — Pure core + unit tests (no I/O)

Each task here is pure functions in `src/core/**` with time + timezone passed in,
and Vitest tests mirroring the file. No network, DB, or real clock.

- [ ] **2.1 Time helpers (`src/lib/time.ts`).** local↔UTC with IANA tz, "is in
  quiet hours", "local day key", "digest/review minute reached". **(R2.2, R3.4)**
  **Verify:** tests across a DST-shifting zone and Asia/Kolkata (no DST).

- [ ] **2.2 LLM output schema (`core/parse/schema.ts`).** Zod schema for the
  intent/operation object from design §2.1. **(R2.2, R9.2)**
  **Verify:** tests — valid payloads parse; malformed ones fail with a usable
  error.

- [ ] **2.3 Phrase → timestamp resolution (`core/parse/resolve.ts`).** Resolve
  date/time phrases in tz → UTC; no time → default 09:00; no date → undated;
  past/ambiguous → `clarify`. **(R2.2, R2.3, R2.4, R2.6)**
  **Verify:** tests — "tomorrow 6pm", "on the 3rd", date-only, "yesterday"
  (past→clarify), vague ("sometime"→clarify).

- [ ] **2.4 Task matching (`core/match`).** Resolve a reference to open task(s):
  button payload → replied-to task → keyword over open tasks; return 0/1/≥2 with
  ranked candidates. **(R4.1, R4.2)**
  **Verify:** tests — exact id match; two-candidate case returns both for a
  numbered prompt; no-match returns empty.

- [ ] **2.5 Scheduling (`core/schedule`).** Compute `remind_at`; quiet-hours
  shift to 07:00; digest(07:30)/review(20:30) "reached" within a 5-min tick.
  **(R3.1, R3.4, R3.5, R3.6)**
  **Verify:** tests — a 23:30 reminder shifts to 07:00; 07:31 counts as digest
  reached; 07:29 does not.

- [ ] **2.6 Nag policy (`core/nag`).** Next nag at +1h/+3h, cap 3, then overdue;
  "owner responded" short-circuits. **(R3.3)**
  **Verify:** tests — nag sequence timings; 4th nag suppressed; response stops
  nags.

- [ ] **2.7 Window/template decision (`core/window`).** `decide(kind, now,
  state, counters) → freeform|template|skip` per design §7. **(R8.1, R8.2,
  R8.4, R8.5)**
  **Verify:** tests — open window → freeform; closed + template kind + under cap
  → template; closed + at cap → skip; closed + no template → skip.

- [ ] **2.8 Recurrence (`core/recurrence`).** RRULE + last due → next occurrence.
  **(R4.8)**
  **Verify:** tests — monthly "on the 1st" and weekly rules produce the right
  next date across a month boundary.

- [ ] **2.9 Context assembly + token budget (`core/context`).** Build the
  5-part context (design §8); truncate recent chat oldest-first to fit ~2,000
  tokens (chars/4 estimator). **(R7.1, R7.2, R7.3)**
  **Verify:** tests — ordering correct; over-budget history truncates oldest
  first; reply-quote always retained.

- [ ] **2.10 Plan + inverse for undo (`core/plan`).** Turn a parsed intent +
  context into a `Plan` of DB actions, and compute the inverse action for
  `state.last_action`. **(R4.7, R9.1 ordering)**
  **Verify:** tests — done→reopen, delete→restore, create→cancel inverses;
  single-level only.

- [ ] **2.11 Memory scenario tests (pure).** The four brief scenarios as
  core-level tests: follow-up "make that 6pm" (resolves against prior message in
  context), two-candidate completion, note recall after simulated week, history
  question with no match → "I have no record of that". **(R10.3)**
  **Verify:** all four pass against core functions with fabricated snapshots.

## Phase 3 — Adapters

- [ ] **3.1 LLM adapter (`adapters/llm`).** `@google/genai` wrapper:
  `generateContent(model, contents, responseSchema)` in JSON mode; model from
  env; fail-fast on a rejected model. Retry-once lives in the service, not here.
  **(R2.2, R9.2)**
  **Verify:** unit test with the SDK mocked — returns parsed JSON; a rejected
  model surfaces a clear error.

- [ ] **3.2 Messaging port + WhatsApp impl (`adapters/messaging`).**
  `MessagingChannel` interface; WhatsApp `sendText`, `sendButtons` (Done/Snooze
  1h/Tomorrow), `sendTemplate` (`task_reminder` Done/Snooze; `daily_digest`),
  `parseInbound` (text, interactive button reply, `context.id` quote).
  **(R3.1, R8.1, R8.2, structure.md port)**
  **Verify:** unit tests — `parseInbound` maps sample payloads (text / button /
  reply-quote) to `InboundMessage[]`; send methods build the correct Cloud API
  body (HTTP mocked).

## Phase 4 — Security edges

- [ ] **4.1 Webhook signature + handshake (`app/api/webhook`).** GET handshake
  (verify token → challenge); POST raw-body HMAC-SHA256 constant-time compare.
  **(R1.1, R1.2)**
  **Verify:** unit/route tests — correct GET returns challenge; wrong token 403;
  tampered body 401; valid signature passes.

- [ ] **4.2 QStash verification (`app/api/tick`).** Verify `Upstash-Signature`
  with current key, fallback next key; 401 otherwise. **(R1.6)**
  **Verify:** route test — a signed request passes, an unsigned/garbage one 401s.

## Phase 5 — Inbound service

- [ ] **5.1 Inbound orchestration (`services/inbound.ts`).** Wire design §4:
  dedupe-insert message, update `last_inbound_at`, assemble context, LLM cap
  check, LLM call + retry-once + raw-fallback, build Plan, write-before-confirm,
  set `last_action`, choose channel, send reply, log throughout.
  **(R1.4, R1.5, R2.1, R6.2, R7.x, R8.3, R9.1, R9.2, R9.3)**
  **Verify:** integration test (DB real/local, LLM + messaging mocked) — capture
  creates tasks and echoes titles+local times; DB-write failure yields a
  failure message and no success confirmation; LLM failure saves a raw undated
  task.

- [ ] **5.2 Command/query/question/memory handling.** Route the non-capture
  intents: done/snooze/reschedule/rename/delete/undo (with disambiguation),
  bucket queries, ancillary question (≤120 words + offer to save), set timezone,
  remember/forget, history full-text search. **(R2.7, R4.1–4.8, R5.1, R5.2,
  R6.1, R7.4, R7.5)**
  **Verify:** integration tests per intent, incl. two-candidate disambiguation,
  set-timezone persistence + existing-task UTC unchanged, history no-match reply,
  undo of the last action.

## Phase 6 — Tick service

- [ ] **6.1 Tick orchestration (`services/tick.ts`).** Wire design §6: select
  due + nags, batch into one message, quiet-hours hold, digest/review gates,
  insert-send-before-dispatch under UNIQUE `dedupe_key`, channel via
  `core/window`, update nag_count/last_reminded_at. No LLM. **(R3.1–3.8, R8.5)**
  **Verify:** integration tests — two due tasks → one batched message; running
  the same tick twice sends once (idempotent); quiet-hours task held to 07:00;
  digest/review fire once per local day.

- [ ] **6.2 Recurrence on completion.** On `done` of a recurring task, create
  the next occurrence. **(R4.8)**
  **Verify:** integration test — completing a monthly task creates the next
  pending occurrence; the done one remains for history.

- [ ] **6.3 Cap notifications.** When `DAILY_LLM_CALL_CAP` or
  `MAX_TEMPLATES_PER_DAY` is first hit in a day, notify once and degrade.
  **(R6.2, R8.4)**
  **Verify:** integration test — cap hit notifies exactly once per day; further
  hits are silent; non-capped features still work.

## Phase 7 — Local simulator

- [ ] **7.1 Simulator (`scripts/simulate.ts`).** Posts fake WhatsApp webhook
  payloads **signed** with the app secret (and a tick signed as QStash) to the
  running local server. Supports text, button reply, and reply-quote payloads,
  and a `--tick` mode with an injectable clock. **(R10.2)**
  **Verify:** against `next dev` with mocked outbound send: `simulate "pay rent
  tomorrow 6pm"` creates a task and prints the echo; `simulate --tick --now
  <ts>` triggers a reminder exactly once.

- [ ] **7.2 End-to-end dry run (no Meta).** Scripted scenario: capture →
  reminder at tick → nag → done → recall. Outbound mocked; DB real/local.
  **Verify:** the scripted run passes with the expected DB state and the
  idempotent single-send behaviour.

## Phase 8 — Full test pass

- [ ] **8.1 Coverage of core.** Ensure every `src/core/**` module has tests;
  run the full suite and typecheck. **(R10.1)**
  **Verify:** `npm test` and `npm run typecheck` green; core modules covered.

## Phase 9 — Setup docs (for real Meta/infra wiring)

- [ ] **9.1 Fill `SETUP.md`.** Step-by-step: Meta developer app + test number;
  add the owner's `+91` number as a test recipient; webhook URL + verify token;
  submit the two templates (`task_reminder`, `daily_digest`) with the exact text
  from design §7.1 and confirm final wording in the editor; Supabase project +
  `DATABASE_URL`; QStash schedule → `/api/tick` every 5 min + signing keys;
  Gemini key + how to list models and set `GEMINI_MODEL`; Vercel env vars +
  deploy.
  **Verify:** a fresh reader can follow it end to end; every env var in
  `.env.example` is explained.

- [ ] **9.2 Pre-launch verification checklist.** Re-verify the rate card, the
  Gemini model id the key can actually call, and template approval status;
  note results in `SETUP.md`.
  **Verify:** checklist completed with current values recorded.

---

## Done when

All Phase 0–8 checks pass (core unit-tested, edges secured, inbound + tick
working idempotently through the signed simulator with outbound mocked), and
Phase 9 docs let the owner wire up Meta, Supabase, QStash, Gemini, and Vercel
without guesswork.
