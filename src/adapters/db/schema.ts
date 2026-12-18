import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * Drizzle schema for Remi (design §3). Postgres via postgres-js.
 *
 * Timestamps are `timestamptz` (stored UTC); resolution to/from local time is
 * done in code using the owner's timezone. Full-text `tsvector` columns and
 * their GIN indexes are NOT declared here — they are added by a hand-authored
 * SQL migration after the generated one (FEAT-002 step 3), because Drizzle does
 * not express GENERATED ALWAYS tsvector columns the way we need.
 */

export const tasks = pgTable(
  "tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    title: text("title").notNull(),
    notes: text("notes"),
    category: text("category"),
    status: text("status").notNull(), // 'pending' | 'done' | 'cancelled'
    dueAt: timestamp("due_at", { withTimezone: true }), // null = undated
    remindAt: timestamp("remind_at", { withTimezone: true }), // null = no timed reminder
    rrule: text("rrule"), // null = one-off
    snoozedUntil: timestamp("snoozed_until", { withTimezone: true }),
    nagCount: integer("nag_count").notNull().default(0),
    lastRemindedAt: timestamp("last_reminded_at", { withTimezone: true }),
    sourceMessageId: uuid("source_message_id"), // → messages.id
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    index("tasks_status_remind_at_idx").on(table.status, table.remindAt),
    index("tasks_status_due_at_idx").on(table.status, table.dueAt),
  ],
);

export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    waMessageId: text("wa_message_id").notNull(),
    direction: text("direction").notNull(), // 'in' | 'out'
    body: text("body"),
    relatedTaskId: uuid("related_task_id"), // → tasks.id
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("messages_wa_message_id_key").on(table.waMessageId),
    index("messages_created_at_idx").on(table.createdAt.desc()),
  ],
);

export const sends = pgTable(
  "sends",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    taskId: uuid("task_id"), // null for digest/review
    kind: text("kind").notNull(), // 'reminder'|'nag'|'digest'|'review'|'system'
    dedupeKey: text("dedupe_key").notNull(), // idempotency; design §6
    channelMessageId: text("channel_message_id"), // WhatsApp message id returned by send
    via: text("via").notNull(), // 'freeform' | 'template'
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("sends_dedupe_key_key").on(table.dedupeKey)],
);

export const notes = pgTable("notes", {
  id: uuid("id").primaryKey().defaultRandom(),
  text: text("text").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const state = pgTable("state", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
});

export type Task = typeof tasks.$inferSelect;
export type NewTask = typeof tasks.$inferInsert;
export type Message = typeof messages.$inferSelect;
export type NewMessage = typeof messages.$inferInsert;
export type Send = typeof sends.$inferSelect;
export type NewSend = typeof sends.$inferInsert;
export type Note = typeof notes.$inferSelect;
export type NewNote = typeof notes.$inferInsert;
export type State = typeof state.$inferSelect;
export type NewState = typeof state.$inferInsert;
