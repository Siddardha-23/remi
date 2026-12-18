import { sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createDb, type DbConnection } from "../../src/adapters/db/client";
import type { LlmAdapter, ResponseSchema } from "../../src/adapters/llm";
import type {
  Button,
  InboundMessage,
  MessagingChannel,
  SendOptions,
  SendResult,
  TemplateSpec,
} from "../../src/adapters/messaging";
import type { Logger } from "../../src/lib/logger";
import { handleInbound, type InboundDeps } from "../../src/services/inbound";
import { runTick, type TickDeps } from "../../src/services/tick";

/**
 * End-to-end dry run (tasks.md 7.2). GATED behind a reachable `DATABASE_URL`:
 * with no Postgres the whole suite skips cleanly (same pattern as
 * tests/adapters/db/queries.test.ts). To run locally, start Postgres, apply the
 * migrations (`npm run db:migrate`) per NOTES.md, then export DATABASE_URL.
 *
 * It drives the REAL service functions (handleInbound, runTick) against the
 * real local database with the messaging channel and LLM MOCKED (outbound
 * bodies captured, no network). `now` is injected so the clock is deterministic.
 * The scripted scenario: capture -> reminder -> idempotent re-tick -> nag ->
 * done -> recall.
 */

const databaseUrl = process.env.DATABASE_URL;

const OWNER_PHONE = "+919876543210";
const TZ = "America/Phoenix";

/** A messaging channel mock that records every outbound body. */
interface CapturingChannel extends MessagingChannel {
  readonly sent: Array<{ method: string; body: string }>;
}

function makeChannel(): CapturingChannel {
  const sent: Array<{ method: string; body: string }> = [];
  let counter = 0;
  const result = (): SendResult => ({ channelMessageId: `out-${++counter}` });
  return {
    sent,
    async sendText(_to: string, body: string, _opts?: SendOptions) {
      sent.push({ method: "text", body });
      return result();
    },
    async sendButtons(_to: string, body: string, _buttons: Button[], _opts?: SendOptions) {
      sent.push({ method: "buttons", body });
      return result();
    },
    async sendTemplate(_to: string, template: TemplateSpec) {
      sent.push({ method: "template", body: template.bodyParams.join(" | ") });
      return result();
    },
    parseInbound() {
      return [];
    },
  };
}

/** Deterministic LLM mock: returns the next queued raw JSON string per call. */
function makeLlm(queue: string[]): LlmAdapter {
  return {
    async generateJson(_contents: string, _schema: ResponseSchema): Promise<string> {
      const next = queue.shift();
      if (next === undefined) {
        throw new Error("LLM mock: no queued response");
      }
      return next;
    },
  };
}

const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

/** Build an inbound text message from the owner. */
function textInbound(text: string, waMessageId: string): InboundMessage {
  return {
    waMessageId,
    from: OWNER_PHONE.replace(/[^\d]/g, ""),
    timestamp: undefined,
    kind: "text",
    text,
    buttonPayload: undefined,
    replyToMessageId: undefined,
  };
}

function countSends(conn: DbConnection): Promise<number> {
  return conn.db
    .execute(sql`select count(*)::int as n from sends`)
    .then((rows) => Number((rows as unknown as Array<{ n: number }>)[0]?.n ?? 0));
}

/** Count persisted `sends` rows of a given kind (reminder/nag/digest/...). */
function countSendsOfKind(conn: DbConnection, kind: string): Promise<number> {
  return conn.db
    .execute(sql`select count(*)::int as n from sends where kind = ${kind}`)
    .then((rows) => Number((rows as unknown as Array<{ n: number }>)[0]?.n ?? 0));
}

describe.skipIf(!databaseUrl)(
  "e2e dry run (requires a reachable DATABASE_URL; skipped without one)",
  () => {
    let conn: DbConnection;
    const url = databaseUrl as string;

    beforeEach(async () => {
      conn = createDb(url);
      await conn.db.execute(
        sql`truncate table tasks, messages, sends, notes, state restart identity cascade`,
      );
    });

    afterAll(async () => {
      if (conn) {
        await conn.close();
      }
    });

    it("captures, reminds once (idempotently), nags, completes, and recalls", async () => {
      const channel = makeChannel();
      // The LLM is called three times: capture, the done command, and the
      // history question (each inbound is classified by one LLM call).
      const llm = makeLlm([
        JSON.stringify({
          intent: "capture",
          items: [
            { title: "pay rent", datePhrase: "tomorrow", timePhrase: "6pm" },
          ],
        }),
        JSON.stringify({
          intent: "command",
          op: "done",
          reference: { text: "rent" },
        }),
        JSON.stringify({ intent: "history", query: "rent" }),
      ]);

      const inboundDeps: InboundDeps = {
        db: conn.db,
        llm,
        channel,
        logger: silentLogger,
        env: {
          ownerPhone: OWNER_PHONE,
          userTz: TZ,
          defaultReminderTime: "09:00",
          dailyLlmCallCap: 100,
          maxTemplatesPerDay: 15,
        },
      };
      const tickDeps: TickDeps = {
        db: conn.db,
        channel,
        logger: silentLogger,
        env: { ownerPhone: OWNER_PHONE, userTz: TZ, maxTemplatesPerDay: 15 },
      };

      // (1) Capture "pay rent tomorrow 6pm" at a known now.
      const captureNow = new Date("2025-01-15T10:00:00.000Z");
      await handleInbound(
        inboundDeps,
        textInbound("pay rent tomorrow 6pm", "wamid.cap"),
        captureNow,
      );

      const tasksAfterCapture = await conn.db.execute(
        sql`select id, title, status, remind_at from tasks`,
      );
      const taskRows = tasksAfterCapture as unknown as Array<{
        id: string;
        title: string;
        status: string;
        remind_at: Date | string | null;
      }>;
      expect(taskRows).toHaveLength(1);
      expect(taskRows[0]?.title).toBe("pay rent");
      expect(taskRows[0]?.status).toBe("pending");
      const remindAt = new Date(taskRows[0]!.remind_at as string);
      // captureNow is 2025-01-15T10:00Z == 03:00 local Phoenix (UTC-7), so
      // "tomorrow" is the 16th; 18:00 on the 16th local == 2025-01-17T01:00:00Z.
      expect(remindAt.toISOString()).toBe("2025-01-17T01:00:00.000Z");

      // (2) Advance to remind_at and run the tick: ONE reminder send.
      // remind_at here is the 16th 18:00 local, which is also the first tick
      // that day at/after 07:30, so the once-per-day morning digest fires too
      // (design §6, dedupe key `digest:<day>`). We therefore assert on the
      // reminder specifically (kind='reminder'), not the raw sends total.
      const sentBeforeTick = channel.sent.length;
      await runTick(tickDeps, remindAt);
      expect(await countSendsOfKind(conn, "reminder")).toBe(1);
      const reminderSend = channel.sent
        .slice(sentBeforeTick)
        .find((s) => s.body.includes("pay rent"));
      expect(reminderSend).toBeDefined();

      // (3) Run the tick AGAIN at the same now: idempotent, no new sends at all
      //     (reminder AND digest are both already recorded under their keys).
      const totalAfterFirstTick = await countSends(conn);
      const sentAfterFirstTick = channel.sent.length;
      await runTick(tickDeps, remindAt);
      expect(await countSends(conn)).toBe(totalAfterFirstTick);
      expect(channel.sent.length).toBe(sentAfterFirstTick);

      // (4) Advance +1h and run the tick: exactly one nag send is dispatched
      //     (the digest already fired for the day, so it does not repeat).
      const nagNow = new Date(remindAt.getTime() + 3_600_000);
      await runTick(tickDeps, nagNow);
      expect(await countSendsOfKind(conn, "nag")).toBe(1);
      const nagSend = channel.sent[channel.sent.length - 1];
      expect(nagSend?.body).toContain("pay rent");

      // (5) The owner says it's done.
      await handleInbound(
        inboundDeps,
        textInbound("done with rent", "wamid.done"),
        nagNow,
      );
      const doneRows = (await conn.db.execute(
        sql`select status from tasks`,
      )) as unknown as Array<{ status: string }>;
      expect(doneRows[0]?.status).toBe("done");

      // (6) A recall/history question answers from the DB (full-text search).
      // The task row ("pay rent") is indexed, so the search finds it; the reply
      // is a non-"no record" answer sourced from the DB, never model memory.
      const recallBefore = channel.sent.length;
      await handleInbound(
        inboundDeps,
        textInbound("did I have anything about rent?", "wamid.recall"),
        nagNow,
      );
      const recallSends = channel.sent.slice(recallBefore);
      expect(recallSends).toHaveLength(1);
      const recallBody = recallSends[0]!.body;
      expect(recallBody).not.toBe("I have no record of that");
      expect(recallBody.toLowerCase()).toContain("rent");
      // 30s: this end-to-end scenario makes many sequential round-trips, which
      // exceed the default 5s against a remote (cloud) Postgres like Supabase.
    }, 30_000);
  },
);
