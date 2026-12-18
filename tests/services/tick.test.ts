import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Task } from "../../src/adapters/db/schema";

/**
 * Tests for the tick service (FEAT-003).
 *
 * Block (a) runs with the db query layer fully MOCKED by an in-memory store, so
 * it needs NO Postgres and exercises the tick orchestration: two due tasks
 * batch into one message; the same tick run twice dispatches exactly once (the
 * second insertSend returns 'skipped'); a quiet-hours now holds dispatch; the
 * morning digest fires once per local day; a template cap first-hit notifies
 * once then is silent; and completing a monthly task via completeTask spawns
 * the next occurrence.
 *
 * Block (b) is gated on DATABASE_URL: with a real db it proves insertSend's
 * on-conflict idempotency end to end. The channel is mocked everywhere so no
 * real network is ever touched.
 */

// --- in-memory db mock ----------------------------------------------------

interface SendRow {
  id: string;
  taskId: string | null;
  kind: string;
  dedupeKey: string;
  via: string;
  channelMessageId: string | null;
}

interface Store {
  tasks: Task[];
  sends: SendRow[];
  messages: { direction: string; createdAt: Date }[];
  state: Map<string, unknown>;
  seq: number;
}

const store: Store = {
  tasks: [],
  sends: [],
  messages: [],
  state: new Map(),
  seq: 0,
};

function resetStore(): void {
  store.tasks = [];
  store.sends = [];
  store.messages = [];
  store.state = new Map();
  store.seq = 0;
}

function nextId(prefix: string): string {
  store.seq += 1;
  return `${prefix}-${store.seq}`;
}

function makeTask(partial: Partial<Task>): Task {
  const row: Task = {
    id: partial.id ?? nextId("task"),
    title: partial.title ?? "untitled",
    notes: partial.notes ?? null,
    category: partial.category ?? null,
    status: partial.status ?? "pending",
    dueAt: partial.dueAt ?? null,
    remindAt: partial.remindAt ?? null,
    rrule: partial.rrule ?? null,
    snoozedUntil: partial.snoozedUntil ?? null,
    nagCount: partial.nagCount ?? 0,
    lastRemindedAt: partial.lastRemindedAt ?? null,
    sourceMessageId: partial.sourceMessageId ?? null,
    createdAt: partial.createdAt ?? new Date(),
    completedAt: partial.completedAt ?? null,
  };
  return row;
}

vi.mock("../../src/adapters/db/queries", () => ({
  selectPendingTasksForTick: vi.fn(async (_db, now: Date) =>
    store.tasks.filter(
      (t) =>
        t.status === "pending" &&
        t.remindAt !== null &&
        t.remindAt.getTime() <= now.getTime() &&
        (t.snoozedUntil === null || t.snoozedUntil.getTime() <= now.getTime()),
    ),
  ),
  recentMessages: vi.fn(async () =>
    store.messages.map((m) => ({ ...m })),
  ),
  insertSend: vi.fn(async (_db, send: Omit<SendRow, "id" | "channelMessageId">) => {
    if (store.sends.some((s) => s.dedupeKey === send.dedupeKey)) {
      return { status: "skipped" };
    }
    const row: SendRow = { id: nextId("send"), channelMessageId: null, ...send };
    store.sends.push(row);
    return { status: "inserted", row };
  }),
  updateSendChannelMessageId: vi.fn(async (_db, id: string, cmid: string) => {
    const s = store.sends.find((x) => x.id === id);
    if (s !== undefined) s.channelMessageId = cmid;
  }),
  updateTaskFields: vi.fn(async (_db, id: string, fields: Partial<Task>) => {
    const t = store.tasks.find((x) => x.id === id);
    if (t === undefined) return undefined;
    Object.assign(t, fields);
    return t;
  }),
  updateTaskStatus: vi.fn(
    async (_db, id: string, status: string, completedAt: Date | null) => {
      const t = store.tasks.find((x) => x.id === id);
      if (t === undefined) return undefined;
      t.status = status;
      t.completedAt = completedAt ?? null;
      return t;
    },
  ),
  createTask: vi.fn(async (_db, t: Partial<Task>) => {
    const row = makeTask(t);
    store.tasks.push(row);
    return row;
  }),
  getStateKey: vi.fn(async (_db, key: string) => store.state.get(key)),
  upsertStateKey: vi.fn(async (_db, key: string, value: unknown) => {
    store.state.set(key, value);
  }),
}));

// Import AFTER the mock is registered.
import { runTick, type TickDeps } from "../../src/services/tick";
import { completeTask } from "../../src/services/complete";

// --- shared fakes ---------------------------------------------------------

interface Sent {
  method: "text" | "buttons" | "template";
  body: string;
}

const sent: Sent[] = [];

function makeChannel() {
  return {
    sendText: vi.fn(async (_to: string, body: string) => {
      sent.push({ method: "text", body });
      return { channelMessageId: nextId("out") };
    }),
    sendButtons: vi.fn(async (_to: string, body: string) => {
      sent.push({ method: "buttons", body });
      return { channelMessageId: nextId("out") };
    }),
    sendTemplate: vi.fn(async (_to: string, template: { bodyParams: string[] }) => {
      sent.push({ method: "template", body: template.bodyParams.join(" | ") });
      return { channelMessageId: nextId("out") };
    }),
    parseInbound: vi.fn(() => []),
  };
}

function makeLogger() {
  const noop = () => {};
  return { debug: noop, info: noop, warn: noop, error: noop };
}

function makeDeps(overrides: Partial<TickDeps["env"]> = {}): TickDeps {
  return {
    db: {} as never,
    channel: makeChannel() as never,
    logger: makeLogger(),
    env: {
      ownerPhone: "+919876543210",
      userTz: "Asia/Kolkata",
      maxTemplatesPerDay: 15,
      ...overrides,
    },
  };
}

// 10:00 IST on 2025-06-01 — window closed (no last_inbound_at) unless set.
const NOW = new Date("2025-06-01T04:30:00Z");

/** Mark the messaging window open so sends go free-form (not template). */
function openWindow(now: Date): void {
  store.state.set("last_inbound_at", new Date(now.getTime() - 1000).toISOString());
}

describe("runTick (mocked db)", () => {
  beforeEach(() => {
    resetStore();
    sent.length = 0;
  });

  it("batches two due reminders into ONE message", async () => {
    openWindow(NOW);
    store.tasks.push(
      makeTask({ title: "pay bill", remindAt: new Date("2025-06-01T04:00:00Z") }),
      makeTask({ title: "call mom", remindAt: new Date("2025-06-01T04:15:00Z") }),
    );
    const deps = makeDeps();
    await runTick(deps, NOW);

    const reminders = sent.filter((s) => s.method === "buttons");
    expect(reminders).toHaveLength(1);
    expect(reminders[0]!.body).toContain("pay bill");
    expect(reminders[0]!.body).toContain("call mom");
  });

  it("dispatches exactly once when the same tick runs twice (idempotent)", async () => {
    openWindow(NOW);
    store.tasks.push(
      makeTask({ title: "pay bill", remindAt: new Date("2025-06-01T04:00:00Z") }),
    );
    const deps = makeDeps();
    await runTick(deps, NOW);
    const afterFirst = sent.length;
    await runTick(deps, NOW);
    expect(sent.length).toBe(afterFirst);
    // The second insertSend lost the conflict race.
    expect(store.sends.filter((s) => s.kind === "reminder")).toHaveLength(1);
  });

  it("holds dispatch during quiet hours (22:00-07:00 local)", async () => {
    // 02:00 IST = 2025-06-01T20:30:00Z the previous UTC day.
    const quietNow = new Date("2025-05-31T20:30:00Z");
    openWindow(quietNow);
    store.tasks.push(
      makeTask({ title: "pay bill", remindAt: new Date("2025-05-31T20:00:00Z") }),
    );
    const deps = makeDeps();
    await runTick(deps, quietNow);
    expect(sent).toHaveLength(0);
    expect(store.sends).toHaveLength(0);
  });

  it("fires the morning digest once per local day", async () => {
    // 08:00 IST = 02:30Z — past 07:30 digest, before 20:30 review.
    const digestNow = new Date("2025-06-01T02:30:00Z");
    openWindow(digestNow);
    store.tasks.push(
      makeTask({
        title: "dentist",
        dueAt: new Date("2025-06-01T05:00:00Z"),
        remindAt: new Date("2025-06-01T05:00:00Z"),
      }),
    );
    const deps = makeDeps();
    await runTick(deps, digestNow);
    const digests = store.sends.filter((s) => s.kind === "digest");
    expect(digests).toHaveLength(1);

    await runTick(deps, digestNow);
    expect(store.sends.filter((s) => s.kind === "digest")).toHaveLength(1);
  });

  it("notifies once when the template cap is first hit, then stays silent", async () => {
    // Window CLOSED so the reminder goes out as a template and trips the cap.
    const deps = makeDeps({ maxTemplatesPerDay: 1 });
    store.tasks.push(
      makeTask({ title: "pay bill", remindAt: new Date("2025-06-01T04:00:00Z") }),
    );
    await runTick(deps, NOW);
    const capNotices = sent.filter((s) => s.body.toLowerCase().includes("daily template limit"));
    expect(capNotices).toHaveLength(1);

    // A later due task the same day: cap already hit, no second notice.
    store.tasks.push(
      makeTask({ title: "water plants", remindAt: new Date("2025-06-01T04:10:00Z") }),
    );
    await runTick(deps, NOW);
    const after = sent.filter((s) => s.body.toLowerCase().includes("daily template limit"));
    expect(after).toHaveLength(1);
  });

  it("completing a monthly recurring task spawns the next occurrence", async () => {
    const task = makeTask({
      title: "pay rent",
      dueAt: new Date("2025-06-01T04:00:00Z"),
      remindAt: new Date("2025-06-01T04:00:00Z"),
      rrule: "FREQ=MONTHLY",
    });
    store.tasks.push(task);
    const result = await completeTask({} as never, task, NOW);
    expect(result.nextTaskId).not.toBeNull();
    expect(result.nextOccurrenceAt).not.toBeNull();
    // The done one stays for history; a fresh pending occurrence exists.
    const done = store.tasks.find((t) => t.id === task.id);
    expect(done!.status).toBe("done");
    const pending = store.tasks.filter((t) => t.status === "pending");
    expect(pending).toHaveLength(1);
    expect(pending[0]!.title).toBe("pay rent");
  });
});

// --- DB-gated idempotency -------------------------------------------------

const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)(
  "insertSend on-conflict idempotency (requires a reachable DATABASE_URL)",
  () => {
    // Imported lazily so the mock above does not shadow the real module here.
    const url = databaseUrl as string;

    it("a repeated dedupe_key is skipped", async () => {
      const { createDb } = await vi.importActual<
        typeof import("../../src/adapters/db/client")
      >("../../src/adapters/db/client");
      const { insertSend } = await vi.importActual<
        typeof import("../../src/adapters/db/queries")
      >("../../src/adapters/db/queries");
      const { sql } = await vi.importActual<typeof import("drizzle-orm")>(
        "drizzle-orm",
      );
      const conn = createDb(url);
      try {
        await conn.db.execute(
          sql`truncate table tasks, messages, sends, notes, state restart identity cascade`,
        );
        const key = `reminder:[]:nag:[]:2025-06-01`;
        const first = await insertSend(conn.db, {
          taskId: null,
          kind: "reminder",
          dedupeKey: key,
          via: "freeform",
        });
        const second = await insertSend(conn.db, {
          taskId: null,
          kind: "reminder",
          dedupeKey: key,
          via: "freeform",
        });
        expect(first.status).toBe("inserted");
        expect(second.status).toBe("skipped");
      } finally {
        await conn.close();
      }
    });

    afterAll(() => {
      /* connections closed per-test */
    });
  },
);
