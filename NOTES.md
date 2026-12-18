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
