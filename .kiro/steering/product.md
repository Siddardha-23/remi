# Product — Remi

Remi is a **personal** WhatsApp reminder and task agent for a single user (the
owner). It is a small, reliable tool, not a product for others. There is exactly
one recipient and one accepted sender: the owner's phone number.

## What it does

The owner messages a WhatsApp number in plain language. Remi:

1. **Captures** tasks and reminders from messages. One message may contain
   several items; each becomes its own task.
2. **Sorts** them into dated reminders, undated pending items, and recurring
   items.
3. **Reminds** at the right local time and **follows up** (nags) until the owner
   acts.
4. **Changes** items on request: done, snoozed, rescheduled, renamed, deleted,
   and can **undo** the last action.
5. **Answers queries**: what's pending / today / tomorrow / this week / overdue.
6. **Remembers** the conversation, task history, and saved facts ("notes"), and
   answers from those database records — never from model memory.
7. **Answers short questions** (ancillary). If a message is a question, not a
   task, Remi answers briefly and offers to save a related reminder.

Tasks are the **primary** function. Question-answering is secondary.

## Principles (priority order)

1. **Correctness of reminders.** A reminder must fire at the right time and keep
   following up until acted on. Reminders, nags, and digests run on ordinary
   code reading the database; they never depend on an LLM call succeeding.
2. **Memory reliability.** The database is the single source of truth. Remi
   answers questions about tasks, history, and notes only from rows supplied in
   context or from a database search. If nothing matches, it says
   "I have no record of that" rather than guessing.
3. **Never drop a message.** If the LLM fails or returns invalid JSON, retry
   once, then save the raw text as an undated pending task and tell the owner.
4. **Write before confirming.** Every state change is persisted before the
   confirmation message is sent. If the write fails, Remi says so; it never
   confirms something that was not saved.
5. **Lowest running cost, fewest moving parts.** Prefer free-form replies, batch
   due reminders into one message, cap templates and LLM calls per day.

## Owner-facing behaviours (summary)

- Set timezone by message ("set timezone Asia/Kolkata"). Default `USER_TZ`
  (America/Phoenix). Changing it affects future parsing/reminders/digests/quiet
  hours; existing tasks keep their absolute UTC time.
- Save a long-term fact ("remember that my consumer number is 1234") and recall
  or "forget" it.
- Reply to a specific WhatsApp message to disambiguate which task is meant.
- Morning digest (07:30) and evening review (20:30). Quiet hours 22:00–07:00.

## Explicitly out of scope for the MVP (future specs, do not build)

- Voice notes and photos of bills (Gemini multimodal)
- Read-only web dashboard
- Telegram channel implementation
- Google Calendar sync
- Google ADK / multi-agent orchestration
