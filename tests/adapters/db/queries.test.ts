import { sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { createDb, type DbConnection } from "../../../src/adapters/db/client";
import {
  createNote,
  createTask,
  fullTextSearch,
  getStateKey,
  getTask,
  insertMessageWithDedupe,
  insertSend,
  openTaskSnapshot,
  recentMessages,
  recentNotes,
  selectPendingTasksForTick,
  updateTaskFields,
  updateTaskStatus,
  upsertStateKey,
} from "../../../src/adapters/db/queries";

/**
 * Integration tests for the db query functions. GATED behind a reachable
 * `DATABASE_URL`: with no Postgres running the whole suite skips cleanly
 * (FEAT-002 NOTE). To run locally, start Postgres and apply the migrations
 * (`npm run db:migrate`) per NOTES.md, then export DATABASE_URL.
 */

const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)(
  "db queries (requires a reachable DATABASE_URL; skipped without one)",
  () => {
    let conn: DbConnection;

    // Non-null: this block only runs when databaseUrl is defined.
    const url = databaseUrl as string;

    beforeEach(async () => {
      conn = createDb(url);
      // Truncate between tests so each run is repeatable.
      await conn.db.execute(
        sql`truncate table tasks, messages, sends, notes, state restart identity cascade`,
      );
    });

    afterAll(async () => {
      if (conn) {
        await conn.close();
      }
    });

    it("inserts a message and reads it back; a duplicate wa_message_id is skipped", async () => {
      const first = await insertMessageWithDedupe(conn.db, {
        waMessageId: "wamid.ABC",
        direction: "in",
        body: "buy milk tomorrow",
      });
      expect(first.status).toBe("inserted");

      const dup = await insertMessageWithDedupe(conn.db, {
        waMessageId: "wamid.ABC",
        direction: "in",
        body: "buy milk tomorrow",
      });
      expect(dup.status).toBe("skipped");

      const recent = await recentMessages(conn.db, new Date());
      expect(recent).toHaveLength(1);
      expect(recent[0]?.body).toBe("buy milk tomorrow");
    });

    it("upserts and reads a state key", async () => {
      await upsertStateKey(conn.db, "timezone", { tz: "Asia/Kolkata" });
      expect(await getStateKey(conn.db, "timezone")).toEqual({
        tz: "Asia/Kolkata",
      });

      await upsertStateKey(conn.db, "timezone", { tz: "America/Phoenix" });
      expect(await getStateKey(conn.db, "timezone")).toEqual({
        tz: "America/Phoenix",
      });

      expect(await getStateKey(conn.db, "missing")).toBeUndefined();
    });

    it("creates, reads, and updates a task", async () => {
      const created = await createTask(conn.db, {
        title: "call plumber",
        status: "pending",
      });
      expect(created.id).toBeTruthy();
      expect(created.nagCount).toBe(0);

      const fetched = await getTask(conn.db, created.id);
      expect(fetched?.title).toBe("call plumber");

      const completedAt = new Date();
      const done = await updateTaskStatus(
        conn.db,
        created.id,
        "done",
        completedAt,
      );
      expect(done?.status).toBe("done");
      expect(done?.completedAt?.getTime()).toBe(completedAt.getTime());

      const renamed = await updateTaskFields(conn.db, created.id, {
        title: "call the plumber back",
      });
      expect(renamed?.title).toBe("call the plumber back");
    });

    it("selects only pending, due, non-snoozed tasks for the tick", async () => {
      const now = new Date("2025-01-15T12:00:00.000Z");
      const past = new Date("2025-01-15T11:00:00.000Z");
      const future = new Date("2025-01-15T13:00:00.000Z");

      const due = await createTask(conn.db, {
        title: "due now",
        status: "pending",
        remindAt: past,
      });
      // Not due yet.
      await createTask(conn.db, {
        title: "future",
        status: "pending",
        remindAt: future,
      });
      // Snoozed past now.
      await createTask(conn.db, {
        title: "snoozed",
        status: "pending",
        remindAt: past,
        snoozedUntil: future,
      });
      // Already done.
      await createTask(conn.db, {
        title: "done",
        status: "done",
        remindAt: past,
      });

      const selected = await selectPendingTasksForTick(conn.db, now);
      expect(selected.map((t) => t.id)).toEqual([due.id]);
    });

    it("returns open tasks nearest-due first, nulls last", async () => {
      const soon = await createTask(conn.db, {
        title: "soon",
        status: "pending",
        dueAt: new Date("2025-01-10T00:00:00.000Z"),
      });
      const later = await createTask(conn.db, {
        title: "later",
        status: "pending",
        dueAt: new Date("2025-01-20T00:00:00.000Z"),
      });
      const undated = await createTask(conn.db, {
        title: "undated",
        status: "pending",
      });

      const snapshot = await openTaskSnapshot(conn.db);
      expect(snapshot.map((t) => t.id)).toEqual([soon.id, later.id, undated.id]);
    });

    it("creates and reads back recent notes", async () => {
      await createNote(conn.db, "consumer number is 1234");
      const list = await recentNotes(conn.db);
      expect(list).toHaveLength(1);
      expect(list[0]?.text).toBe("consumer number is 1234");
    });

    it("records a send and skips a duplicate dedupe_key", async () => {
      const first = await insertSend(conn.db, {
        kind: "digest",
        dedupeKey: "digest:2025-01-15",
        via: "freeform",
      });
      expect(first.status).toBe("inserted");

      const dup = await insertSend(conn.db, {
        kind: "digest",
        dedupeKey: "digest:2025-01-15",
        via: "freeform",
      });
      expect(dup.status).toBe("skipped");
    });

    it("finds a seeded keyword via full-text search across sources", async () => {
      await createTask(conn.db, {
        title: "renew passport soon",
        status: "pending",
      });
      await insertMessageWithDedupe(conn.db, {
        waMessageId: "wamid.SEARCH",
        direction: "in",
        body: "where is my passport",
      });
      await createNote(conn.db, "passport expires in March");

      const hits = await fullTextSearch(conn.db, "passport");
      const sources = hits.map((h) => h.source).sort();
      expect(sources).toEqual(["message", "note", "task"]);

      const nothing = await fullTextSearch(conn.db, "zzzznotpresent");
      expect(nothing).toHaveLength(0);
    });
  },
);
