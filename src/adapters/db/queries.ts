import { and, desc, eq, gte, isNull, lte, or, sql } from "drizzle-orm";

import type { Database } from "./client";
import {
  messages,
  notes,
  sends,
  state,
  tasks,
  type Message,
  type NewMessage,
  type NewSend,
  type Note,
  type Send,
  type Task,
} from "./schema";

/**
 * Typed query functions for the db adapter (design §9, FEAT-002 step 4). Each
 * takes a Drizzle `Database` handle as its first argument so callers own the
 * connection and these stay easy to test. They return plain data for the core
 * and service layers. No connecting, no env access here.
 */

/** Result of an on-conflict-aware insert: whether a new row was written. */
export type InsertOutcome<T> =
  | { status: "inserted"; row: T }
  | { status: "skipped" };

// --- messages -------------------------------------------------------------

/**
 * Insert an inbound/outbound message, deduplicated on `wa_message_id`
 * (design §4, R1.5). On conflict nothing is written and `skipped` is returned.
 */
export async function insertMessageWithDedupe(
  db: Database,
  message: NewMessage,
): Promise<InsertOutcome<Message>> {
  const rows = await db
    .insert(messages)
    .values(message)
    .onConflictDoNothing({ target: messages.waMessageId })
    .returning();
  const row = rows[0];
  if (row === undefined) {
    return { status: "skipped" };
  }
  return { status: "inserted", row };
}

/**
 * Most recent messages for context assembly: last `limit` within `withinMs`
 * of `now`, newest first (design §8 item 5; caller reverses to oldest-first).
 */
export async function recentMessages(
  db: Database,
  now: Date,
  limit = 10,
  withinMs = 6 * 60 * 60 * 1000,
): Promise<Message[]> {
  const since = new Date(now.getTime() - withinMs);
  return db
    .select()
    .from(messages)
    .where(gte(messages.createdAt, since))
    .orderBy(desc(messages.createdAt))
    .limit(limit);
}

// --- state ----------------------------------------------------------------

/** Insert or update a `state` key/value singleton (design §3). */
export async function upsertStateKey(
  db: Database,
  key: string,
  value: unknown,
): Promise<void> {
  await db
    .insert(state)
    .values({ key, value })
    .onConflictDoUpdate({ target: state.key, set: { value } });
}

/** Read a single `state` value by key; `undefined` when absent. */
export async function getStateKey(
  db: Database,
  key: string,
): Promise<unknown | undefined> {
  const rows = await db
    .select()
    .from(state)
    .where(eq(state.key, key))
    .limit(1);
  return rows[0]?.value;
}

// --- task CRUD ------------------------------------------------------------

/** Create a task; returns the inserted row. */
export async function createTask(
  db: Database,
  task: typeof tasks.$inferInsert,
): Promise<Task> {
  const rows = await db.insert(tasks).values(task).returning();
  const row = rows[0];
  if (row === undefined) {
    throw new Error("createTask: insert returned no row");
  }
  return row;
}

/** Read a task by id; `undefined` when absent. */
export async function getTask(
  db: Database,
  id: string,
): Promise<Task | undefined> {
  const rows = await db.select().from(tasks).where(eq(tasks.id, id)).limit(1);
  return rows[0];
}

/** Update a task's status (and optional completion time); returns the row. */
export async function updateTaskStatus(
  db: Database,
  id: string,
  status: string,
  completedAt: Date | null = null,
): Promise<Task | undefined> {
  const rows = await db
    .update(tasks)
    .set({ status, completedAt })
    .where(eq(tasks.id, id))
    .returning();
  return rows[0];
}

/** Update arbitrary task fields (reschedule, rename, snooze …); returns the row. */
export async function updateTaskFields(
  db: Database,
  id: string,
  fields: Partial<typeof tasks.$inferInsert>,
): Promise<Task | undefined> {
  const rows = await db
    .update(tasks)
    .set(fields)
    .where(eq(tasks.id, id))
    .returning();
  return rows[0];
}

/**
 * Tasks due for the tick: pending, `remind_at` at or before `now`, and not
 * snoozed past `now` (design §6). Returned soonest-reminder first.
 */
export async function selectPendingTasksForTick(
  db: Database,
  now: Date,
): Promise<Task[]> {
  return db
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.status, "pending"),
        lte(tasks.remindAt, now),
        or(isNull(tasks.snoozedUntil), lte(tasks.snoozedUntil, now)),
      ),
    )
    .orderBy(tasks.remindAt);
}

/**
 * Open-task snapshot for context assembly: up to `limit` pending tasks ordered
 * by nearest due date (nulls last) (design §8 item 2).
 */
export async function openTaskSnapshot(
  db: Database,
  limit = 30,
): Promise<Task[]> {
  return db
    .select()
    .from(tasks)
    .where(eq(tasks.status, "pending"))
    .orderBy(sql`${tasks.dueAt} asc nulls last`)
    .limit(limit);
}

// --- notes ----------------------------------------------------------------

/** Insert a note ("remember that …"); returns the row. */
export async function createNote(db: Database, text: string): Promise<Note> {
  const rows = await db.insert(notes).values({ text }).returning();
  const row = rows[0];
  if (row === undefined) {
    throw new Error("createNote: insert returned no row");
  }
  return row;
}

/** Most recent notes for context assembly (design §8 item 3). */
export async function recentNotes(db: Database, limit = 20): Promise<Note[]> {
  return db
    .select()
    .from(notes)
    .orderBy(desc(notes.createdAt))
    .limit(limit);
}

// --- sends ----------------------------------------------------------------

/**
 * Record a send, deduplicated on `dedupe_key` (design §6). The insert happens
 * before dispatch; losing the conflict race means another tick already sent,
 * so the caller skips. Returns whether a new row was written.
 */
export async function insertSend(
  db: Database,
  send: NewSend,
): Promise<InsertOutcome<Send>> {
  const rows = await db
    .insert(sends)
    .values(send)
    .onConflictDoNothing({ target: sends.dedupeKey })
    .returning();
  const row = rows[0];
  if (row === undefined) {
    return { status: "skipped" };
  }
  return { status: "inserted", row };
}

/**
 * Record the channel's returned message id on a `sends` row after a successful
 * dispatch (design §6). Idempotency rests on the row's existence, not this
 * field, so this is a best-effort follow-up write.
 */
export async function updateSendChannelMessageId(
  db: Database,
  id: string,
  channelMessageId: string,
): Promise<void> {
  await db
    .update(sends)
    .set({ channelMessageId })
    .where(eq(sends.id, id));
}

// --- full-text search -----------------------------------------------------

/** A single full-text search hit, tagged with the table it came from. */
export type SearchHit =
  | { source: "task"; id: string; text: string; createdAt: Date }
  | { source: "message"; id: string; text: string; createdAt: Date }
  | { source: "note"; id: string; text: string; createdAt: Date };

/**
 * Full-text search over tasks (title + notes), messages (body), and notes
 * (text) using the generated `tsvector` columns and `plainto_tsquery`
 * (design §7.4 / R7.4). Results are newest-first across all three sources.
 */
export async function fullTextSearch(
  db: Database,
  query: string,
  limit = 20,
): Promise<SearchHit[]> {
  const q = sql`plainto_tsquery('english', ${query})`;
  // The `search` tsvector columns are added by the hand-authored full-text
  // migration (0001_fulltext.sql) and are not declared in the Drizzle schema,
  // so they are referenced as raw SQL identifiers here.

  const taskHits = await db
    .select({
      id: tasks.id,
      text: tasks.title,
      createdAt: tasks.createdAt,
    })
    .from(tasks)
    .where(sql`${tasks}.search @@ ${q}`)
    .orderBy(desc(tasks.createdAt))
    .limit(limit);

  const messageHits = await db
    .select({
      id: messages.id,
      text: messages.body,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(sql`${messages}.search @@ ${q}`)
    .orderBy(desc(messages.createdAt))
    .limit(limit);

  const noteHits = await db
    .select({
      id: notes.id,
      text: notes.text,
      createdAt: notes.createdAt,
    })
    .from(notes)
    .where(sql`${notes}.search @@ ${q}`)
    .orderBy(desc(notes.createdAt))
    .limit(limit);

  const combined: SearchHit[] = [
    ...taskHits.map((r) => ({
      source: "task" as const,
      id: r.id,
      text: r.text,
      createdAt: r.createdAt,
    })),
    ...messageHits.map((r) => ({
      source: "message" as const,
      id: r.id,
      text: r.text ?? "",
      createdAt: r.createdAt,
    })),
    ...noteHits.map((r) => ({
      source: "note" as const,
      id: r.id,
      text: r.text,
      createdAt: r.createdAt,
    })),
  ];

  combined.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return combined.slice(0, limit);
}
