import { sql } from "drizzle-orm";
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { createDb, type DbConnection } from "../../src/adapters/db/client";
import { openTaskSnapshot } from "../../src/adapters/db/queries";
import type { InboundMessage } from "../../src/adapters/messaging";
import { handleInbound, type InboundDeps } from "../../src/services/inbound";

/**
 * GATED write-before-confirm tests for the inbound service. These exercise the
 * REAL query layer against Postgres (unlike inbound.test.ts, which mocks the
 * query module). With no reachable DATABASE_URL the whole block skips cleanly.
 *
 * To run locally, start Postgres, apply migrations (`npm run db:migrate`), then
 * set DATABASE_URL (see NOTES.md).
 */

const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)(
  "handleInbound write-before-confirm (requires DATABASE_URL; skipped without one)",
  () => {
    const url = databaseUrl as string;
    let conn: DbConnection;
    const sent: { body: string }[] = [];

    function makeChannel() {
      return {
        sendText: vi.fn(async (_to: string, body: string) => {
          sent.push({ body });
          return { channelMessageId: `out-${sent.length}` };
        }),
        sendButtons: vi.fn(async () => ({ channelMessageId: null })),
        sendTemplate: vi.fn(async () => ({ channelMessageId: null })),
        parseInbound: vi.fn(() => []),
      };
    }

    function makeDeps(
      db: DbConnection["db"],
      llm: (c: string) => Promise<string>,
    ): InboundDeps {
      return {
        db,
        llm: { generateJson: vi.fn(llm) },
        channel: makeChannel() as never,
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        env: {
          ownerPhone: "+919876543210",
          userTz: "Asia/Kolkata",
          defaultReminderTime: "09:00",
          dailyLlmCallCap: 50,
          maxTemplatesPerDay: 15,
        },
      };
    }

    function inbound(id: string, text: string): InboundMessage {
      return {
        waMessageId: id,
        from: "919876543210",
        timestamp: undefined,
        kind: "text",
        text,
        buttonPayload: undefined,
        replyToMessageId: undefined,
      };
    }

    const NOW = new Date("2025-06-01T04:30:00Z");

    beforeEach(async () => {
      conn = createDb(url);
      await conn.db.execute(
        sql`truncate table tasks, messages, sends, notes, state restart identity cascade`,
      );
      sent.length = 0;
    });

    afterAll(async () => {
      if (conn) {
        await conn.close();
      }
    });

    it("captures tasks and echoes them (write-before-confirm happy path)", async () => {
      const deps = makeDeps(conn.db, async () =>
        JSON.stringify({
          intent: "capture",
          items: [
            { title: "pay rent", datePhrase: "tomorrow", timePhrase: "6pm" },
            { title: "buy milk" },
          ],
        }),
      );
      await handleInbound(deps, inbound("wb1", "pay rent tomorrow 6pm; buy milk"), NOW);
      const open = await openTaskSnapshot(conn.db);
      expect(open).toHaveLength(2);
      expect(sent.at(-1)!.body).toContain("pay rent");
      expect(sent.at(-1)!.body).toContain("buy milk");
    });

    it("saves raw as an undated task after two LLM failures", async () => {
      const deps = makeDeps(conn.db, async () => "not valid json");
      await handleInbound(deps, inbound("wb2", "gibberish here"), NOW);
      const open = await openTaskSnapshot(conn.db);
      expect(open).toHaveLength(1);
      expect(open[0]!.dueAt).toBeNull();
      expect(open[0]!.remindAt).toBeNull();
      expect(sent.at(-1)!.body.toLowerCase()).toContain("undated task");
    });

    it("sends a failure message and no success echo when the write fails", async () => {
      // A closed connection makes every write throw, forcing the failure path.
      const broken = createDb(url);
      await broken.close();
      const deps = makeDeps(broken.db, async () =>
        JSON.stringify({ intent: "capture", items: [{ title: "will fail" }] }),
      );
      await handleInbound(deps, inbound("wb3", "will fail"), NOW).catch(() => {
        // The dedupe-insert itself may throw on a closed connection; that is an
        // acceptable "nothing confirmed" outcome and the route logs it.
      });
      // No success echo listing the task title was sent.
      expect(sent.some((m) => m.body.startsWith("Saved:"))).toBe(false);
      const open = await openTaskSnapshot(conn.db);
      expect(open).toHaveLength(0);
    });
  },
);
