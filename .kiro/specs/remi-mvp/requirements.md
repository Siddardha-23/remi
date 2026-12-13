# Requirements — remi-mvp

Requirements for the Remi MVP, in EARS notation. Terms:

- **Owner** — the single authorized user, identified by `OWNER_PHONE` (E.164,
  `+91…`). The only accepted sender and the only recipient.
- **Bot** — the WhatsApp business number Remi sends from.
- **Window** — the 24-hour period after the owner's most recent inbound message,
  during which free-form messages are allowed.
- **Tick** — the QStash-triggered run of `POST /api/tick` every 5 minutes.
- **Local time** — time in the owner's current timezone (state `timezone`,
  default `USER_TZ` = `America/Phoenix`).

EARS keywords used: **WHEN** (event), **WHILE** (state), **IF/THEN**
(condition), **WHERE** (feature/optional), and **SHALL** for every requirement.

---

## 1. Identity, security, and webhook

- **1.1** WHEN a `GET /api/webhook` request arrives with `hub.mode=subscribe`
  and `hub.verify_token` equal to `WHATSAPP_VERIFY_TOKEN`, the system SHALL
  respond `200` with the `hub.challenge` value; otherwise it SHALL respond
  `403`.
- **1.2** WHEN a `POST /api/webhook` request arrives, the system SHALL compute an
  HMAC-SHA256 over the **raw request body** keyed with `WHATSAPP_APP_SECRET`,
  compare it in constant time against the hex after `sha256=` in
  `X-Hub-Signature-256`, and IF they do not match THEN it SHALL respond `401`
  and process nothing.
- **1.3** WHEN a signed `POST /api/webhook` passes verification, the system SHALL
  respond `200` immediately and perform all processing in the background
  (`waitUntil`).
- **1.4** IF an inbound message's sender is not `OWNER_PHONE`, THEN the system
  SHALL ignore it (no processing, no reply) and record that it was ignored.
- **1.5** WHEN an inbound message carries a WhatsApp message id already present
  in `messages.wa_message_id`, the system SHALL treat it as a duplicate and
  SHALL NOT process it again.
- **1.6** WHEN a `POST /api/tick` request arrives, the system SHALL verify the
  `Upstash-Signature` JWT using the current signing key and, on failure, the
  next signing key, and IF neither verifies THEN it SHALL respond `401` and do
  nothing.
- **1.7** The system SHALL read every secret and configuration value from
  environment variables and SHALL NOT contain secrets in source or logs.

## 2. Capture

- **2.1** WHEN the owner sends a message containing one or more to-dos, the
  system SHALL create one task per item and SHALL reply with a confirmation echo
  listing each task's title and its resolved local date/time (or "no date" when
  undated).
- **2.2** The system SHALL use the LLM only to extract fields (title, date
  phrase, time phrase, recurrence, category, intent) and SHALL resolve date/time
  phrases to absolute timestamps in code using the owner's timezone, storing
  them in UTC.
- **2.3** IF an item has a date but no time, THEN the system SHALL set its
  reminder time to `DEFAULT_REMINDER_TIME` (default 09:00 local).
- **2.4** IF an item has no date, THEN the system SHALL store it as an undated
  pending task with no timed reminder, surfaced in digests and pending queries.
- **2.5** WHERE an item is due "tomorrow", the system SHALL additionally include
  it as a heads-up in the evening review of the day before.
- **2.6** IF a date or time is ambiguous or resolves to a time in the past, THEN
  the system SHALL ask one clarifying question for that item and SHALL NOT guess
  a timestamp.
- **2.7** WHEN the owner sends "set timezone <IANA name or city>", the system
  SHALL resolve it to an IANA timezone, store it in state, confirm the change,
  and use it for all future parsing, reminders, digests, and quiet hours; IF the
  value cannot be resolved to a valid IANA zone THEN it SHALL ask the owner to
  restate it and SHALL NOT change the stored timezone.
- **2.8** WHEN the timezone changes, the system SHALL keep every existing task's
  absolute UTC time unchanged.

## 3. Remind and follow up

- **3.1** WHEN a task's `remind_at` is reached (local time, task still pending),
  the tick SHALL send a reminder for it with quick-reply buttons
  **Done**, **Snooze 1h**, and **Tomorrow**.
- **3.2** WHEN more than one task is due within the same tick, the system SHALL
  batch them into a single message rather than sending one message per task.
- **3.3** IF a reminded task receives no owner response, THEN the system SHALL
  follow up at +1 hour and +3 hours after the reminder, to a maximum of 3 nags
  total, after which it SHALL stop nagging and carry the task into the next
  morning digest as overdue.
- **3.4** WHILE local time is within quiet hours (22:00–07:00), the system SHALL
  hold non-urgent reminders and nags and SHALL send them at 07:00.
- **3.5** WHEN local time reaches 07:30, the tick SHALL send a morning digest
  listing today's items, overdue items, and the count of undated pending items.
- **3.6** WHEN local time reaches 20:30, the tick SHALL send an evening review
  listing what is still open today and what is due tomorrow.
- **3.7** The system SHALL drive all reminders, nags, digests, and reviews from
  the tick reading the tasks table with ordinary code, and these SHALL NOT
  depend on any LLM call succeeding.
- **3.8** The system SHALL record every send in the `sends` table, and the tick
  SHALL be idempotent such that a re-run or retry never sends the same reminder,
  nag, digest, or review twice.

## 4. Complete and change

- **4.1** WHEN the owner taps **Done** or sends a completion phrase (e.g.
  "done", "paid"), the system SHALL mark the correct task done, resolving the
  target by button payload or replied-to message id first, then by matching
  against open tasks.
- **4.2** IF more than one open task plausibly matches a completion or change
  request, THEN the system SHALL reply with a numbered list of candidates and
  ask which one, and SHALL NOT change any task until the owner answers.
- **4.3** WHEN the owner asks to snooze a task, the system SHALL set its reminder
  forward by the requested interval (default 1 hour) and confirm the new time.
- **4.4** WHEN the owner asks to reschedule a task to a new date/time, the system
  SHALL resolve it in local time, update the task, and confirm the new time.
- **4.5** WHEN the owner asks to rename a task, the system SHALL update its title
  and confirm.
- **4.6** WHEN the owner asks to delete a task, the system SHALL set it to
  cancelled and confirm.
- **4.7** WHEN the owner says "undo", the system SHALL reverse the last recorded
  change action (create, done, snooze, reschedule, rename, delete, note saved)
  and confirm what was reversed; IF there is no reversible last action THEN it
  SHALL say so.
- **4.8** WHERE a task is recurring, the system SHALL store an RRULE, and WHEN
  such a task is marked done it SHALL create the next occurrence from the RRULE.

## 5. Query

- **5.1** WHEN the owner asks "what's pending", "today", "tomorrow", "this week",
  or "overdue", the system SHALL reply with a short list grouped by the
  requested bucket, computed from the tasks table in local time.
- **5.2** IF a query matches no tasks, THEN the system SHALL say there is nothing
  in that bucket rather than inventing items.

## 6. Question answering (ancillary)

- **6.1** IF an inbound message is a question and not a task or command, THEN the
  system SHALL answer briefly (about 120 words or fewer) and offer to save a
  related reminder.
- **6.2** WHILE the daily LLM call count has reached `DAILY_LLM_CALL_CAP`, the
  system SHALL decline further LLM-dependent answers, notify the owner once, and
  continue to handle non-LLM features (reminders, digests, queries).

## 7. Conversation and long-term memory

- **7.1** The system SHALL build the context for every LLM call from the database
  and SHALL NOT rely on model memory. Context SHALL comprise: the last 10
  messages (both directions) from the past 6 hours oldest-first; a compact list
  of open tasks (id, title, due time, status), max 30, nearest-due first; the
  current local date, time, weekday, and timezone; and the 20 most recent notes.
- **7.2** The system SHALL keep total context under about 2,000 tokens per call,
  truncating the oldest messages first, and SHALL never send more history than
  that.
- **7.3** WHEN an inbound message is a reply to a specific WhatsApp message
  (`context.id` present), the system SHALL include that quoted message and its
  related task as the primary reference for resolving the request.
- **7.4** WHEN the owner asks a history question (e.g. "what did I tell you about
  X", "did I pay X last month"), the system SHALL answer from a Postgres
  full-text search over the tasks and messages tables (including completed
  tasks), and IF nothing matches THEN it SHALL reply "I have no record of that"
  and SHALL NOT answer from model memory.
- **7.5** WHEN the owner says "remember that …", the system SHALL store the fact
  in the `notes` table and confirm; WHEN the owner says "forget that …", it
  SHALL delete the matching note and confirm, and IF no matching note is found
  THEN it SHALL say so.

## 8. Cost and messaging-window control

- **8.1** WHILE the window is open, the system SHALL send owner-facing messages
  as free-form text (with reply buttons where applicable).
- **8.2** IF the window is closed when a reminder or digest must be sent, THEN
  the system SHALL send the corresponding approved utility template instead of
  free-form.
- **8.3** The system SHALL track `last_inbound_at` in state and update it on
  every accepted inbound message from the owner.
- **8.4** WHILE the number of templates sent today has reached
  `MAX_TEMPLATES_PER_DAY`, the system SHALL stop sending templates, notify the
  owner once, and carry affected items forward.
- **8.5** The system SHALL prefer free-form over templates and SHALL batch all
  reminders due in the same tick into one message to minimize cost.

## 9. Reliability and data integrity

- **9.1** The system SHALL persist every state change (create, done, snooze,
  reschedule, rename, delete, note saved) to the database and verify the write
  succeeded **before** sending any confirmation; IF the write fails THEN it
  SHALL tell the owner it failed and SHALL NOT send a success confirmation.
- **9.2** IF an LLM call fails or returns JSON that fails Zod validation, THEN
  the system SHALL retry once, and IF it fails again THEN it SHALL save the raw
  inbound text as an undated pending task and tell the owner, so that no inbound
  message is ever dropped.
- **9.3** The system SHALL emit a structured log entry for every inbound message
  received, every LLM result, every database action, and every send.
- **9.4** The system SHALL treat the database as the single source of truth for
  all task, history, and note answers.

## 10. Testability and local development

- **10.1** The system SHALL implement all core logic (parse-result → DB actions,
  scheduling, nag policy, window/template decision, context assembly, RRULE
  next-occurrence, task matching) as pure functions with Vitest unit tests.
- **10.2** The system SHALL provide a local simulator script that posts
  correctly signed fake WhatsApp webhook payloads and invokes the tick, so the
  full flow is testable before any Meta setup.
- **10.3** The system SHALL include unit tests for the memory scenarios: a
  follow-up referring to the previous message ("make that 6pm"), completing a
  task by vague reference with two candidates, recalling a saved note a week
  later, and a history question with no match.

## Out of scope (MVP)

Voice notes and photos (multimodal), a web dashboard, the Telegram channel,
Google Calendar sync, and Google ADK / multi-agent orchestration are **not** in
this spec. Each is a later spec.
