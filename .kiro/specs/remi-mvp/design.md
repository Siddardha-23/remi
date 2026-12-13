# Design — remi-mvp

How the MVP is built. Follows the layering in `structure.md`: thin edges
(route handlers) → services (orchestration) → pure core (unit-tested, no I/O) →
adapters (DB, LLM, messaging). Requirement ids (e.g. **R2.2**) refer to
`requirements.md`.

## 1. Decisions carried from review

- **Quiet hours urgency (R3.4):** for the MVP **nothing is urgent** — every
  reminder and nag whose send time falls in 22:00–07:00 local is held until
  07:00. No urgent flag in the MVP schema; a later spec can add one.
- **Query buckets (R5.1):** pending, today, tomorrow, this week, overdue.
- **Undo (R4.7):** single level — only the most recent reversible action, read
  from `state.last_action`.
- **Gemini model:** `GEMINI_MODEL` defaults to `gemini-flash-lite-latest`.

## 2. Component overview

```
app/api/webhook/route.ts   GET handshake; POST verify+dedupe+200+waitUntil → services/inbound
app/api/tick/route.ts      verify Upstash JWT → services/tick

src/services/
  inbound.ts   one inbound message, end to end
  tick.ts      one 5-minute tick: due reminders, nags, digests, reviews

src/core/      PURE (time + tz passed in; no I/O)
  parse/       Zod schema for LLM output; phrase→UTC resolution; intent routing
  schedule/    remind_at, quiet-hours shift, digest/review window checks
  nag/         next nag time, nag cap, overdue transition
  window/      free-form vs template decision
  context/     assemble context object; token budgeting/truncation
  recurrence/  RRULE → next occurrence
  match/       inbound/button → open task(s); candidate ranking

src/adapters/
  db/          Drizzle schema + query functions + migrations
  llm/         @google/genai client; generateContent(model, prompt, schema)
  messaging/   MessagingChannel port + WhatsApp implementation

src/lib/       env (zod-validated), logger, time helpers
scripts/simulate.ts   signed fake webhook/tick driver
```

### 2.1 The intent model

The LLM returns a single JSON object describing the owner's message as a set of
**operations**, not prose. Intents (one message can carry several captures, but
one primary command/query/question):

- `capture` — list of extracted task items (title, date phrase, time phrase,
  recurrence phrase, category).
- `command` — `done | snooze | reschedule | rename | delete | undo`, with a task
  reference (free-text, position, or "the X") and parameters.
- `query` — one of the buckets.
- `history` — a free-text history question → triggers full-text search in code.
- `question` — ancillary Q&A.
- `set_timezone` — target zone phrase.
- `remember` / `forget` — a note.

Code (not the model) resolves references to task ids, phrases to timestamps, and
runs searches. The model never emits a timestamp or a task id it invented.

## 3. Data model (Drizzle / Postgres)

Starting schema from the brief, with types and the indexes the flows need.

```
tasks
  id               uuid pk
  title            text not null
  notes            text
  category         text
  status           text not null  -- 'pending' | 'done' | 'cancelled'
  due_at           timestamptz    -- null = undated
  remind_at        timestamptz    -- null = no timed reminder
  rrule            text           -- null = one-off
  snoozed_until    timestamptz
  nag_count        int not null default 0
  last_reminded_at timestamptz
  source_message_id uuid          -- → messages.id
  created_at       timestamptz not null default now()
  completed_at     timestamptz
  -- full-text: generated tsvector over title+notes, GIN indexed
  -- indexes: (status, remind_at), (status, due_at)

messages
  id             uuid pk
  wa_message_id  text unique not null
  direction      text not null  -- 'in' | 'out'
  body           text
  related_task_id uuid          -- → tasks.id
  created_at     timestamptz not null default now()
  -- full-text: generated tsvector over body, GIN indexed
  -- index: (created_at desc)

sends
  id                 uuid pk
  task_id            uuid           -- null for digest/review
  kind               text not null  -- 'reminder'|'nag'|'digest'|'review'|'system'
  dedupe_key         text unique not null  -- idempotency; see §6
  channel_message_id text           -- WhatsApp message id returned by send
  via                text not null  -- 'freeform' | 'template'
  sent_at            timestamptz not null default now()

notes
  id          uuid pk
  text        text not null
  created_at  timestamptz not null default now()
  -- full-text GIN index over text

state                           -- key/value singletons
  key    text pk
  value  jsonb not null
  -- keys: last_inbound_at, timezone, last_action,
  --       counters:YYYY-MM-DD (llm_calls, templates_sent, caps_notified)
```

The `dedupe_key` UNIQUE on `sends` is the backbone of tick idempotency (§6).
`last_action` in `state` stores the undo payload (§5.4).

## 4. Sequence — inbound message

```
Meta ──POST /api/webhook──▶ webhook route
  route: read RAW body bytes
  route: HMAC-SHA256(raw, APP_SECRET) == X-Hub-Signature-256 ?  (R1.2)
          └─ no ─▶ 401, stop
  route: parse JSON; MessagingChannel.parseInbound → InboundMessage[]
  route: sender == OWNER_PHONE ?  (R1.4)   └─ no ─▶ 200, ignore (logged)
  route: respond 200 immediately           (R1.3)
  route: waitUntil( handleInbound(msg) )

handleInbound(msg)  [services/inbound]
  db: insert messages (unique wa_message_id)
        └─ conflict ─▶ duplicate, stop            (R1.5)
  db: set state.last_inbound_at = now            (R8.3 → window reopens)
  core/context.assemble(db snapshot, now, tz)    (R7.1, R7.2, R7.3)
  caps: llm_calls_today < DAILY_LLM_CALL_CAP ?   (R6.2)
          └─ at cap ─▶ notify once, skip LLM, degrade
  llm.generateContent(model, prompt(context,msg), ParsedSchema)
        ├─ ok ─▶ Zod validate
        └─ fail/invalid ─▶ retry once
                             └─ still fail ─▶ save raw as undated task,
                                              tell owner, stop     (R9.2)
  core/parse.plan(parsed, context, now, tz) → Plan
        (resolves phrases→UTC, refs→task ids, buckets, searches to run)
  for each DB action in Plan:
     db.write(action)                             (R9.1 write-before-confirm)
       └─ write fails ─▶ tell owner it failed, stop
  db: set state.last_action = reverse-of(Plan)    (R4.7)
  decide channel via core/window (window is open here, inbound just arrived)
  messaging.send(reply)  (echo/confirm/answer/clarify)   (R2.1 …)
  db: record message 'out'; structured logs throughout   (R9.3)
```

Ambiguity (R2.6) and multi-candidate matches (R4.2) end the flow by sending one
clarifying question and **not** writing changes; the owner's next message
resolves it via the conversation context.

## 5. Core logic detail

### 5.1 Parse and resolve (`core/parse`, `core/match`)
- Zod schema validates the LLM output shape (intent + operations). Invalid →
  treated as an LLM failure (R9.2).
- Phrase→timestamp: resolve date/time phrases in the owner's tz, produce UTC.
  No time → `DEFAULT_REMINDER_TIME`. No date → undated. Past/ambiguous →
  `clarify` (R2.3, R2.4, R2.6).
- Reference→task id (`core/match`): priority order (1) button payload task id,
  (2) replied-to message's related task, (3) full-text/keyword over open tasks.
  0 matches → ask; 1 → act; ≥2 → numbered candidate list (R4.1, R4.2).

### 5.2 Schedule (`core/schedule`)
- `remind_at` from resolved due time (or due date + default time).
- Quiet-hours shift: if a send time is within 22:00–07:00 local, move to 07:00
  same/next day (R3.4).
- Window checks: given local now, is it a digest minute (07:30) or review minute
  (20:30)? Tick granularity is 5 min, so "reached" means "due at or before now
  and not yet sent today" (§6 dedupe prevents repeats).

### 5.3 Nag policy (`core/nag`)
- After a reminder with no owner response: schedule nag at +1h, then +3h from the
  original reminder; `nag_count` cap 3; then stop and mark for the next morning
  digest as overdue (R3.3). "Owner responded" = any inbound after
  `last_reminded_at`, or the task left `pending`.

### 5.4 Undo (`core/` + state)
- Each applied Plan computes its inverse (e.g. done→reopen with prior
  remind_at; delete→restore; create→cancel) and stores it in
  `state.last_action`. "undo" applies the inverse once, then clears it (R4.7).

### 5.5 Recurrence (`core/recurrence`)
- Store RRULE on capture when a recurrence phrase is present. On `done` of a
  recurring task, compute the next occurrence (RRULE + last due) and create a
  new pending task; the completed one stays done for history (R4.8).

### 5.6 Context assembly (`core/context`) — see §8.

## 6. Sequence — tick (idempotent)

```
QStash ──POST /api/tick──▶ tick route
  route: verify Upstash-Signature (current key, else next key)  (R1.6)
          └─ fail ─▶ 401
  route: 200 after processing (tick is short; may also waitUntil)

runTick(now)  [services/tick]   — pure selection, effectful send
  tz   = state.timezone
  due  = db.tasks where status=pending and remind_at <= now
           and (snoozed_until is null or snoozed_until <= now)
  nags = core/nag.selectDue(due-history, now)
  grp  = batch all due+nag items into ONE message            (R3.2, R8.5)
  if local now in quiet hours: hold non-urgent → 07:00        (R3.4)
  digest = (local now >= 07:30 today) and not sent today?     (R3.5)
  review = (local now >= 20:30 today) and not sent today?     (R3.6)

  for each send S in {reminders-batch, digest, review}:
     dedupe_key = f(kind, task-set or date, local-day)        (R3.8)
     INSERT INTO sends(dedupe_key …) ON CONFLICT DO NOTHING
        ├─ inserted 0 rows ─▶ already sent, skip (idempotent)
        └─ inserted 1 row  ─▶ choose channel (core/window), send,
                              update sends.channel_message_id
  update nag_count / last_reminded_at for reminded tasks
  no LLM is called anywhere in the tick                        (R3.7)
```

Idempotency rests on inserting the `sends` row **before** dispatch under a
UNIQUE `dedupe_key`: a retried or overlapping tick loses the insert race and
skips the send. `dedupe_key` examples: `reminder:<sorted task ids>:<local-day>`,
`digest:<local-day>`, `review:<local-day>`, `nag:<task id>:<nag_count>`.

## 7. Window / template decision (`core/window`)

Pure function: `decide(kind, now, state, countersToday) → 'freeform' | 'template' | 'skip'`.

```
                          ┌─────────────────────────────────────────┐
  need to send (kind)     │ windowOpen = now - last_inbound_at < 24h │
                          └───────────────┬─────────────────────────┘
                                          │
                      windowOpen? ──yes──▶ send FREEFORM (buttons where useful)
                          │                 (R8.1; counts toward 1,000/mo free)
                          no
                          │
             kind has an approved template? ──no──▶ SKIP + carry forward, log
                          │ yes
                          │
         templates_sent_today < MAX_TEMPLATES_PER_DAY ? ──no──▶ notify once,
                          │ yes                                   SKIP, carry fwd (R8.4)
                          ▼
                  send TEMPLATE (task_reminder | daily_digest)   (R8.2)
```

Free-form is always preferred (R8.5). Templates are only for sends that must go
out while the window is closed (reminders, digests). Query/answer/confirm
replies are reactions to an inbound message, so the window is open by definition
and they are always free-form.

### 7.1 Approved WhatsApp templates (submit manually in Business Manager)

Both **utility** category, strictly transactional wording so Meta does not
recategorise them as marketing. Submit exactly as below.

**`task_reminder`** (utility; buttons: quick-reply Done, Snooze)
```
Reminder: {{1}} is due at {{2}}. Reply Done when finished, or Snooze to be reminded later.
```
- `{{1}}` = task title, `{{2}}` = due time (local). Buttons: `Done`, `Snooze`.

**`daily_digest`** (utility; no buttons)
```
Your task summary: {{1}}
```
- `{{1}}` = the digest/review summary text built by code.

(If Meta requires buttonless bodies to avoid a trailing variable, code appends a
period; final wording is confirmed against the Business Manager editor at setup
time and noted in `SETUP.md`.)

## 8. Per-call context assembly (R7.1, R7.2)

`core/context.assemble(snapshot, now, tz) → ContextObject`, built entirely from
DB rows. Order and budget:

```
1. Header         current local date, time, weekday, timezone        (R7.1.3)
2. Open tasks     ≤30, nearest due first: id, title, due(local), status (R7.1.2)
3. Notes          20 most recent                                     (R7.1.4)
4. Reply quote    if context.id present: the quoted msg + its task   (R7.3)
5. Recent chat    last 10 messages, past 6h, oldest first            (R7.1.1)
```

Token budgeting (R7.2): target < ~2,000 tokens. Fixed parts (header, tasks,
notes, reply quote) are kept; **recent chat is truncated oldest-first** until
the estimate fits. Estimation is a cheap chars/4 heuristic in a pure function so
it is unit-testable and deterministic.

History questions (R7.4) do **not** go through this context window: the model's
`history` intent triggers a Postgres full-text search over `messages`, `tasks`
(including done), and `notes`; the search rows are summarised in code. No match
→ "I have no record of that". This keeps recall independent of the token budget
and of model memory (R9.4).

## 9. Adapters

- **db** — Drizzle schema matching §3; query functions return plain data for the
  core. Migrations are SQL under `drizzle/`, committed.
- **llm** — thin `@google/genai` wrapper: `generateContent(model, contents,
  responseSchema)` with JSON response mode; model from `GEMINI_MODEL`. Fails
  fast with a clear error if the model is rejected. Enforces the retry-once
  policy's single call per attempt (retry handled in the service).
- **messaging** — `MessagingChannel` port (`sendText`, `sendButtons`,
  `sendTemplate`, `parseInbound`). WhatsApp implementation calls the Cloud API
  `/{phone_number_id}/messages`, maps buttons to interactive replies, maps
  templates to the template payload, and parses inbound webhook payloads
  (text, interactive button replies, and `context.id` reply quotes) into
  `InboundMessage[]`.

## 10. Failure handling summary

| Failure | Behaviour | Req |
|---|---|---|
| Bad webhook signature | 401, nothing processed | R1.2 |
| Non-owner sender | 200, ignored, logged | R1.4 |
| Duplicate `wa_message_id` | stop, no reprocess | R1.5 |
| Bad QStash signature | 401 | R1.6 |
| LLM fail / invalid JSON | retry once → save raw as undated task, tell owner | R9.2 |
| DB write fails | tell owner it failed; no success confirmation | R9.1 |
| LLM daily cap hit | notify once; non-LLM features continue | R6.2 |
| Template daily cap hit | notify once; carry items forward | R8.4 |
| Window closed, no template for kind | skip + carry forward + log | R8.2 |

## 11. Logging

One correlation id per inbound message and per tick. Structured log lines for:
inbound received, LLM result (intent + validity), each DB action, each send
(kind, via, dedupe_key, channel_message_id). No secrets or full tokens in logs.
(R9.3)
