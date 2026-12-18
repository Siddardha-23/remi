# Remi — Implementation Notes

Open-point decisions and local-dev conventions settled during Phase 0.

## Pinned dependency versions

Resolved against the npm registry at scaffold time (Node v24.13, npm 11.10).
Ranges are caret; the lockfile pins exact resolutions.

| Package          | Range       | Notes |
|------------------|-------------|-------|
| next             | ^16.5.3     | App Router, route handlers only, no UI |
| react / react-dom| ^19.2.0     | Peer of Next 16 |
| typescript       | ^5.9.0      | Stable 5.x. **Not** the new TS7 native `latest` (7.x) — the ecosystem (Next/drizzle/vitest) has not validated against it; revisit later. |
| vitest           | ^3.2.7      | Proven stable line. `latest` is a very new 5.x major; stay on 3.x for now. |
| zod              | ^4.6.7      | Edge validation (env now; webhook/LLM later) |
| drizzle-orm      | ^0.45.4     | Postgres via postgres-js |
| drizzle-kit      | ^0.31.11    | Migration generate/apply |
| postgres         | ^4.3.0      | postgres-js driver |
| @google/genai    | ^3.12.0     | Unified Gen AI SDK (NOT legacy @google/generative-ai) |
| @upstash/qstash  | ^2.13.0     | QStash schedule + signature Receiver |
| rrule            | ^2.8.1      | Recurrence (see below) |
| tsx              | ^4.23.16    | Run TS scripts (simulate, Phase 7) |

## Design decisions

- **Recurrence → `rrule`.** Next-occurrence computed with
  `RRule.fromString(...).after(lastDue, false)`. Implemented in Phase 2
  (`src/core/recurrence`).
- **Timezone math → built-in `Intl`.** `Intl.DateTimeFormat.formatToParts`
  gives local wall-clock parts; UTC is reconstructed by probing the zone offset
  twice to stay DST-correct. No extra timezone dependency. Lives in
  `src/lib/time.ts` and is fully pure.
- **Token estimate → `Math.ceil(chars / 4)`** (design section 8). A cheap pure
  heuristic for context budgeting; no tokenizer dependency.
- **Env access → single validated module** (`src/lib/env.ts`, Zod). No scattered
  `process.env`. Secrets never logged (logger redacts by key denylist + tag).

## Known `npm audit` advisories (dev-only, accepted)

`npm audit` reports 7 advisories, all in **dev tooling** transitive deps:
vitest's `@vitest/mocker`/`tinypool` (mock registration, dev server) and
drizzle-kit's bundled `@esbuild-kit` loader (`esbuild` dev server). None are
reachable from the production route handlers. The offered `audit fix --force`
downgrades drizzle-kit and jumps vitest to a new 5.x major (breaking); not worth
it for dev-only paths. Re-evaluate when vitest 5.x and drizzle-kit settle.

## Database-test gating

Phases 0 and 2 build and test with **no database**. Phase 1 DB-dependent tests
(migration apply, query integration) are gated with
`describe.skipIf(!process.env.DATABASE_URL)` and skip cleanly when absent.

To run the gated tests locally, start Postgres and export the URL (PowerShell):

```powershell
docker run --rm -e POSTGRES_PASSWORD=postgres -p 5432:5432 postgres:16
$env:DATABASE_URL = 'postgres://postgres:postgres@localhost:5432/postgres'
npm test
```

## Phase 3-4 decisions (adapters + security edges)

- **LLM adapter is a single attempt.** `createLlmAdapter().generateJson` makes
  exactly one `ai.models.generateContent` call in JSON mode
  (`responseMimeType: "application/json"` + `responseSchema`) and returns the
  raw `.text` unparsed. Retry-once + raw-fallback stays in the Phase-5 service.
  A rejected/unknown model is surfaced as `LlmError{ modelRejected: true }`
  (fail-fast per tech.md §1). The `@google/genai` client is injectable so tests
  mock the SDK — no real network.
- **Messaging types live in `src/adapters/messaging/channel.ts`** (open point
  resolved): the `MessagingChannel` port plus `Button`/`TemplateSpec`/
  `SendResult`/`SendOptions`/`InboundMessage`. The WhatsApp impl
  (`whatsapp.ts`) takes an injectable `fetchImpl` so outbound bodies are
  asserted with HTTP mocked. `parseInboundPayload` is exported pure for direct
  unit testing. Reminder button/template presets (Done / Snooze 1h / Tomorrow
  free-form; Done / Snooze template) live in the `index.ts` barrel.
- **Route seam stubs (open point resolved).** The post-verification handoff in
  each route is a clearly-named local async no-op with a `TODO(phase-N)`:
  `handleVerifiedInbound` in the webhook route (Phase 5) and `runVerifiedTick`
  in the tick route (Phase 6). This phase wires verification + handshake only.
- **QStash verification** uses `@upstash/qstash` `Receiver.verify`, which tries
  the current signing key then falls back to the next key internally and throws
  on failure (we map a throw or a missing header to 401). Verified against the
  installed 2.13.0 `receiver.ts`.
- **Vitest `@/*` alias.** Route handlers use the `@/*` import alias (Next.js
  convention); `vitest.config.ts` now mirrors it to `./src` so route tests
  resolve the same modules Next builds against.

## Phase 5-7 decisions

Carry-forward fixes from the Phase 3-4 review plus open points resolved for the
service layer. Later FEATs follow these.

- **FIX-1 — QStash URL/subject check.** `Receiver.verify` is now called with a
  `url` so the JWT subject claim is validated, not just the signature. The url
  resolves to `QSTASH_URL` when set, else the incoming `request.url`.
  `QSTASH_URL` is a new **optional** env (`src/lib/env.ts`, listed blank in
  `.env.example`): the public URL of the deployed `/api/tick` endpoint. The
  `@upstash/qstash` type docs warn `request.url` can differ behind a proxy or
  when the server binds `0.0.0.0`, so **`QSTASH_URL` is the robust production
  setting**; the request-URL fallback keeps local/simulator runs working.
- **FIX-2 — model-rejection detection.** The LLM adapter now decides
  `modelRejected` from a numeric HTTP status on the SDK error first.
  `@google/genai` exports `ApiError extends Error { status: number }` and
  `APIError { status; statusCode }`; statuses 400/403/404 mean the model id was
  rejected. The old message-substring heuristic (`looksLikeModelRejection`) is
  kept only as a last-resort fallback when the error carries no numeric status.
  Fail-fast shape is unchanged: still throws `LlmError{ modelRejected }` with
  the model id in the message.
- **FIX-3 — constant-time handshake compare.** `verifyHandshake` now compares
  the verify token with `node:crypto.timingSafeEqual` over UTF-8 buffers
  (null-guard first, length-mismatch => false), mirroring
  `verifyWhatsAppSignature`. Behaviour (mode/challenge checks, `HandshakeResult`
  shape) is unchanged.
- **'this week' bucket** = local now through the end of the upcoming local
  Sunday (23:59:59.999 local). Later query FEATs use this bound.
- **Snooze / reschedule.** Reuse `core/parse/resolve.resolveWhen` for date/time
  phrases; add a pure `parseInterval` helper for bare intervals
  (`"1 hour"`, `"30 min"`). Snooze defaults to **+1h from now** when no interval
  parses (R4.3); reschedule needs a resolvable date/time else clarify.
- **Service log events** (one correlation id per inbound / per tick):
  `inbound.received`, `inbound.duplicate`, `inbound.llm_result`,
  `inbound.cap_hit`, `db.action`, `send.dispatched`, `tick.start`,
  `tick.batch`, `tick.send`, `tick.skip_dedupe`.

## Phase 5 decisions (inbound service, FEAT-002)

- **Recurrence phrase grammar** (`core/recurrence.recurrencePhraseToRRule`):
  every day/daily, every week/weekly, every <weekday>, every month/monthly,
  every year/yearly/annually. Anything else → `null` (stored one-off). A
  recurring capture gets an RRULE only when it also resolves to a timed instant
  (the RRULE needs a `dtstart` anchor); undated recurring items stay one-off.
- **Snooze/reschedule** (`core/parse/resolve.parseInterval`): bare intervals
  (`30 min`, `2 hours`, `1 day`, `2 weeks`, `an hour`) → ms. Snooze tries an
  interval first, then a date/time phrase (`resolveWhen`), else defaults to +1h
  from now (R4.3). Reschedule needs a resolvable date/time else it clarifies.
- **'this week' query bucket** = local now through the end of the upcoming local
  Sunday (23:59 local), converted to UTC via `localDateTimeToUtc`.
- **Day counters** live in `state` under `counters:<localDayKey>` as
  `{ llmCalls, templatesSent }`. The inbound service increments `llmCalls` on
  every real model call and checks it against `DAILY_LLM_CALL_CAP` before the
  classify call and before a question answer. FEAT-003 reuses `templatesSent`
  against `MAX_TEMPLATES_PER_DAY`.
- **Undo** (`state.last_action`) stores `{description, inverse}`. A capture's
  `create → cancel` placeholders (empty `taskId`) are substituted with the REAL
  inserted ids by the service before persisting. `undo` replays the inverse
  then sets `last_action` to `null`.
- **Parsed response schema** handed to the model is `z.toJSONSchema(
  parsedMessageSchema, { unrepresentable: "any" })` (zod v4 converter).
- **Service state keys:** `last_inbound_at` (ISO string), `timezone` (IANA
  string; `set_timezone` validates via `new Intl.DateTimeFormat`),
  `last_action`.
- **Build caveat (environmental, not a FEAT-002 regression) — FIXED in Phase 7:**
  `npm run build` (next build / Turbopack) failed in the worktree with "Could
  not find the Next.js package (next/package.json)" because `node_modules` is
  shared from the repo root and Turbopack's root detection trips on it. Verified
  pre-existing: it failed identically on the Phase 3-4 baseline commit `eb65aaf`,
  before any Phase 5 code. Phase 7 resolves it by pinning `turbopack.root` in
  `next.config.ts` (see below), so `npm run build` is now green in the worktree.

## Phase 7 decisions (simulator + E2E dry run, FEAT-004)

- **`scripts/simulate.ts` adds NO new dependency.** The QStash JWT is signed
  with `node:crypto` HMAC (HS256) rather than `jose` (which is only a
  transitive, not a declared, dependency). The signed shape mirrors
  `tests/app/tick.route.test.ts` (issuer `Upstash`, subject = the tick URL,
  base64url SHA-256 `body` claim, iat/nbf/exp/jti). WhatsApp payloads are signed
  with the real `computeWhatsAppSignature` from
  `src/adapters/messaging/signature.ts`, so the live `/api/webhook` route
  verifies exactly what the simulator sends. CLI: `simulate "<text>"` (text),
  `simulate --button <id> --reply <wamid>` (button tap), `simulate --tick
  [--now <iso>]` (signed tick, `--now` carried as `{ now }` in the body). Usage
  is documented at the top of the script and in SETUP.md §6.
- **`tests/e2e/dry-run.test.ts` drives the services directly, not HTTP.** It
  calls `handleInbound` / `runTick` with the messaging channel and LLM mocked
  (outbound bodies captured, deterministic queued LLM JSON) against a real local
  Postgres, gated with `describe.skipIf(!process.env.DATABASE_URL)` and the same
  truncate-in-`beforeEach` cleanup as `tests/adapters/db/queries.test.ts`. The
  scripted scenario asserts capture -> single reminder -> idempotent re-tick (no
  second `sends` row) -> nag -> done -> DB-sourced recall.
- **`turbopack.root` pin in `next.config.ts`.** Fixes the build caveat above.
  `next.config.ts` walks up from `__dirname` to the first directory that
  actually contains `node_modules/next` and pins `turbopack.root` to it. In the
  worktree that is the repo root (where the shared install lives); in a normal
  (non-worktree) checkout it is the project directory, so the deployed build is
  unaffected.

## Phase 8-9 decisions (full test pass + setup docs)

- **Live-DB run executed.** Docker Desktop was up; an ephemeral `postgres:16`
  container on host port **55432** (to dodge any local 5432) applied both
  committed migrations (`npm run db:migrate` → `0000` schema + hand-authored
  `0001_fulltext`) and then `npm test` ran with `DATABASE_URL` set so all
  `describe.skipIf(!DATABASE_URL)` suites executed: **172 tests, 0 skipped**.
  The full-text `search` columns + GIN indexes were confirmed present and the
  seeded-keyword search returned rows. Container torn down afterward. No new
  deps added.

- **FIX — logical `now` stamps message `created_at` (real bug the live run
  surfaced).** `insertMessageWithDedupe` used the DB `defaultNow()` for
  `created_at`. The services thread an injected `now` everywhere (structure.md:
  "pass the current time in so tests are reproducible"), so under an injected
  clock the message timestamps diverged from `now`. That broke the tick's
  **nag responded-check** (`respondedTaskIds` compares inbound `created_at`
  against `last_reminded_at`): a message stamped with wall-clock looked like a
  reply "after" the reminder, suppressing the nag. Fix: `handleInbound`'s
  dedupe-insert and the `reply()` helper now pass `created_at: now`. In
  production `now` is `new Date()` (the routes pass it), so `created_at` matches
  the old DB default to the millisecond — no user-visible change; only
  determinism under an injected/simulated clock is restored. `reply()` gained a
  required `now` param; `applyUndo`/`answerHistory`/`applySetTimezone` gained
  `now` to pass it through. The mocked `inbound.test.ts` could not catch this
  because it stubs the query module.

- **FIX — DB-gated suites must not run in parallel (real bug the live run
  surfaced).** `queries`, `inbound.db`, and `dry-run` all share one Postgres and
  `truncate` the same tables in `beforeEach`; Vitest's default file parallelism
  raced them (an extra row leaked into a two-task assertion). `vitest.config.ts`
  now sets `fileParallelism: !process.env.DATABASE_URL` — full parallelism for
  the default no-DB dev run (fast, suites independent), serialized files only
  when `DATABASE_URL` is set.

- **FIX — two wrong assertions in `dry-run.test.ts` (test bugs, not product).**
  (1) "tomorrow 6pm" from `captureNow` 2025-01-15T10:00Z (03:00 Phoenix) is the
  16th 18:00 local = **2025-01-17T01:00:00Z** (UTC-7), not the `...-16T...` the
  comment claimed. (2) That remind_at is also the day's first tick ≥07:30 local,
  so the once-per-day morning digest correctly fires alongside the reminder
  (design §6, dedupe key `digest:<day>`). The test now asserts on the
  kind-filtered `sends` (reminder / nag counts) instead of the raw total, which
  is the real intent (one reminder, idempotent re-tick, one nag) and survives
  the legitimate digest.

- **Phase 8 coverage.** Every `src/core/**` module has a mirroring test file
  (`context`, `match`, `nag`, `parse/{resolve,schema}`, `plan`, `recurrence`,
  `schedule`, `window`) plus the four memory-scenario tests. No gaps; no new
  core tests needed.

- **Worktree install.** Git worktrees don't share the repo-root `node_modules`;
  ran `npm install` in the worktree from the committed lockfile (no version
  changes).

## Vertex AI migration (owner decision)

- **Why.** The owner explicitly asked to run the LLM through **Vertex AI**
  instead of a Gemini Developer API key, accepting GCP billing and
  service-account-key auth. tech.md §6 records the deviation + trade-off.
- **SDK init.** Same `@google/genai` (v3.12.0), same `ai.models.generateContent`
  JSON call. Only the constructor changed: `new GoogleGenAI({ vertexai: true,
  project, location, googleAuthOptions: { credentials } })` instead of
  `{ apiKey }`. Verified against the installed d.ts: `GoogleGenAIOptions` exposes
  `vertexai`, `project`, `location`, and `googleAuthOptions?: GoogleAuthOptions`.
- **ADC approach — inline credentials (chosen), not a temp file.** The installed
  `google-auth-library` (v10.9.1) `GoogleAuthOptions.credentials` accepts a
  `JWTInput` (the parsed service-account key object). So the chosen path is:
  store the key JSON **base64-encoded** in `GOOGLE_VERTEX_CREDENTIALS_JSON`,
  decode + `JSON.parse` it at adapter construction, and pass the object inline
  via `googleAuthOptions.credentials`. **No file on disk** and no
  `GOOGLE_APPLICATION_CREDENTIALS` path — this is the clean fit for Vercel's
  read-only serverless filesystem, so the documented temp-file fallback was not
  needed. The adapter declares a local `ServiceAccountCredentials` type (JWTInput
  subset) so it doesn't import from the transitive google-auth-library.
- **Env.** `GEMINI_API_KEY` removed. Added required `GOOGLE_VERTEX_PROJECT`,
  `GOOGLE_VERTEX_LOCATION`, and `GOOGLE_VERTEX_CREDENTIALS_JSON`. The last is
  validated fail-fast at startup (Zod `.refine`): it must base64-decode to
  parseable JSON. `GEMINI_MODEL` kept as-is (Vertex accepts the same ids).
- **No new runtime deps.** `google-auth-library` is already transitive under
  `@google/genai`; nothing added to package.json.
- **Logger denylist** gained `credential` so `GOOGLE_VERTEX_CREDENTIALS_JSON` is
  redacted in logs (it has no `key`/`token`/`secret` substring).
