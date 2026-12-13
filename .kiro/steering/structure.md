# Structure — Remi

Conventions and layout. The goal is a clear split between **pure core logic**
(unit-tested, no I/O) and **thin edges** (route handlers, DB, LLM, WhatsApp).

## Layered architecture

```
inbound webhook / tick
        │
   route handler (edge)      ← verify signature, dedupe, 200 fast, waitUntil
        │
   application services      ← orchestrate: load context, call LLM, apply plan
        │
   pure core logic           ← no I/O, fully unit-tested
        │
   adapters (ports)          ← DB (Drizzle), LLM (@google/genai), Messaging
```

Dependencies point inward. Core logic imports nothing from adapters; adapters
are passed in or called by the service layer.

## Proposed directory layout

```
remi/
  app/
    api/
      webhook/route.ts        # GET verify handshake + POST inbound
      tick/route.ts           # QStash-signed 5-min tick
  src/
    core/                     # PURE, unit-tested, no I/O
      parse/                  # LLM-result schema (Zod) + field→timestamp resolution
      schedule/               # remind_at, quiet hours, digest/review windows
      nag/                    # nag policy (+1h, +3h, max 3, then digest)
      window/                 # 24h free-form vs template decision
      context/                # per-call context assembly + token budgeting
      recurrence/             # RRULE next-occurrence
      match/                  # match inbound/button to open tasks
    services/                 # orchestration (impure): wire core + adapters
      inbound.ts              # handle one inbound message end to end
      tick.ts                 # one tick: reminders, nags, digests, reviews
    adapters/
      db/                     # Drizzle schema, queries, migrations wiring
      llm/                    # @google/genai client, generateContent call
      messaging/
        channel.ts            # MessagingChannel interface (port)
        whatsapp.ts           # WhatsApp Cloud API implementation
    lib/                      # logging, env parsing/validation, time helpers
  drizzle/                    # SQL migrations (committed)
  scripts/
    simulate.ts               # posts fake signed webhook payloads; invokes tick
  tests/                      # Vitest unit tests mirroring src/core
  .env.example
  SETUP.md
```

Exact names may shift during design, but the **core / services / adapters**
split is fixed.

## The MessagingChannel port

```ts
interface MessagingChannel {
  sendText(to: string, body: string, opts?): Promise<SendResult>;
  sendButtons(to: string, body: string, buttons: Button[], opts?): Promise<SendResult>;
  sendTemplate(to: string, template: TemplateSpec): Promise<SendResult>;
  parseInbound(req: RawInbound): InboundMessage[];
}
```

Core logic and services depend only on this interface. The WhatsApp class is the
only MVP implementation; a Telegram class can be added later without touching
core logic.

## Coding conventions

- **TypeScript strict.** No `any` at module boundaries; validate external input
  (webhook payloads, LLM output, env) with Zod at the edge.
- **Pure core.** Everything in `src/core/` is deterministic: inputs in, values
  out, no network/DB/clock access. Pass the current time and timezone in as
  parameters so tests are reproducible.
- **Write before confirm.** Services persist state, check the write succeeded,
  then send. Never send a confirmation for an unsaved change.
- **Idempotency.** Dedupe inbound on `wa_message_id`; record every send and
  check before sending so the tick never double-sends.
- **Structured logs** at each edge: inbound received, LLM result, DB action,
  send dispatched. One correlation id per inbound message / per tick.
- **Env access** goes through one validated module in `src/lib`; no
  `process.env.X` scattered through the code. `GEMINI_MODEL` defaults to
  `gemini-flash-lite-latest`.
- **Migrations** are SQL files committed under `drizzle/`; schema changes ship
  as migrations, never ad-hoc.

## Testing conventions

- Unit tests mirror `src/core/` one-to-one and cover the memory scenarios from
  the brief (follow-up reference, two-candidate completion, note recall,
  no-match history question) as pure-function tests.
- The simulator (`scripts/simulate.ts`) is the integration harness for local,
  pre-Meta testing: it signs payloads the same way Meta/QStash do.
