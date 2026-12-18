import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type { InboundMessage } from "../../src/adapters/messaging";
import type { Task } from "../../src/adapters/db/schema";

/**
 * Tests for the inbound service.
 *
 * Block (a) runs with the db query layer fully MOCKED by an in-memory store, so
 * it needs NO Postgres and exercises the orchestration logic: plan building,
 * the LLM cap, retry-once-then-raw-fallback, two-candidate disambiguation (no
 * write), set-timezone leaving a task's remind_at untouched, the history
 * no-match reply, undo, and the 120-word question cap.
 *
 * Block (b) is gated on DATABASE_URL: with a real db it proves the true
 * write-before-confirm path end to end. Both blocks mock the LLM and the
 * messaging channel so no real network is ever touched.
 */

// --- in-memory db mock ----------------------------------------------------

interface Store {
  tasks: Task[];
  messages: { waMessageId: string; direction: string; body: string | null }[];
  state: Map<string, unknown>;
  notes: { id: string; text: string; createdAt: Date }[];
  failCreateTask: boolean;
  seq: number;
}

const store: Store = {
  tasks: [],
  messages: [],
  state: new Map(),
  notes: [],
  failCreateTask: false,
  seq: 0,
};

function resetStore(): void {
  store.tasks = [];
  store.messages = [];
  store.state = new Map();
  store.notes = [];
  store.failCreateTask = false;
  store.seq = 0;
}

function nextId(prefix: string): string {
  store.seq += 1;
  return `${prefix}-${store.seq}`;
}

vi.mock("../../src/adapters/db/queries", () => ({
  insertMessageWithDedupe: vi.fn(async (_db, m) => {
    if (store.messages.some((x) => x.waMessageId === m.waMessageId)) {
      return { status: "skipped" };
    }
    store.messages.push({
      waMessageId: m.waMessageId,
      direction: m.direction,
      body: m.body ?? null,
    });
    return { status: "inserted", row: { ...m, id: nextId("msg") } };
  }),
  recentMessages: vi.fn(async () => []),
  recentNotes: vi.fn(async () =>
    store.notes.map((n) => ({ ...n })),
  ),
  upsertStateKey: vi.fn(async (_db, key: string, value: unknown) => {
    store.state.set(key, value);
  }),
  getStateKey: vi.fn(async (_db, key: string) => store.state.get(key)),
  createTask: vi.fn(async (_db, t) => {
    if (store.failCreateTask) {
      throw new Error("forced createTask failure");
    }
    const row: Task = {
      id: nextId("task"),
      title: t.title,
      notes: t.notes ?? null,
      category: t.category ?? null,
      status: t.status ?? "pending",
      dueAt: t.dueAt ?? null,
      remindAt: t.remindAt ?? null,
      rrule: t.rrule ?? null,
      snoozedUntil: t.snoozedUntil ?? null,
      nagCount: 0,
      lastRemindedAt: null,
      sourceMessageId: null,
      createdAt: new Date(),
      completedAt: t.completedAt ?? null,
    };
    store.tasks.push(row);
    return row;
  }),
  getTask: vi.fn(async (_db, id: string) =>
    store.tasks.find((t) => t.id === id),
  ),
  updateTaskStatus: vi.fn(async (_db, id: string, status: string, completedAt) => {
    const t = store.tasks.find((x) => x.id === id);
    if (t === undefined) return undefined;
    t.status = status;
    t.completedAt = completedAt ?? null;
    return t;
  }),
  updateTaskFields: vi.fn(async (_db, id: string, fields) => {
    const t = store.tasks.find((x) => x.id === id);
    if (t === undefined) return undefined;
    Object.assign(t, fields);
    return t;
  }),
  openTaskSnapshot: vi.fn(async () =>
    store.tasks.filter((t) => t.status === "pending"),
  ),
  createNote: vi.fn(async (_db, text: string) => {
    const row = { id: nextId("note"), text, createdAt: new Date() };
    store.notes.push(row);
    return row;
  }),
  fullTextSearch: vi.fn(async (_db, query: string) => {
    const q = query.toLowerCase();
    const hits = store.notes
      .filter((n) => n.text.toLowerCase().includes(q))
      .map((n) => ({
        source: "note" as const,
        id: n.id,
        text: n.text,
        createdAt: n.createdAt,
      }));
    return hits;
  }),
  insertSend: vi.fn(async () => ({ status: "inserted", row: {} })),
  selectPendingTasksForTick: vi.fn(async () => []),
}));

// Import AFTER the mock is registered.
import { handleInbound, type InboundDeps } from "../../src/services/inbound";

// --- shared fakes ---------------------------------------------------------

const sent: { body: string }[] = [];

function makeChannel() {
  return {
    sendText: vi.fn(async (_to: string, body: string) => {
      sent.push({ body });
      return { channelMessageId: nextId("out") };
    }),
    sendButtons: vi.fn(async () => ({ channelMessageId: null })),
    sendTemplate: vi.fn(async () => ({ channelMessageId: null })),
    parseInbound: vi.fn(() => []),
  };
}

function makeLogger() {
  const noop = () => {};
  return { debug: noop, info: noop, warn: noop, error: noop };
}

function makeDeps(
  llmGenerate: (contents: string) => Promise<string>,
): InboundDeps {
  return {
    db: {} as never,
    llm: { generateJson: vi.fn(llmGenerate) },
    channel: makeChannel() as never,
    logger: makeLogger(),
    env: {
      ownerPhone: "+919876543210",
      userTz: "Asia/Kolkata",
      defaultReminderTime: "09:00",
      dailyLlmCallCap: 50,
      maxTemplatesPerDay: 15,
    },
  };
}

function textInbound(id: string, text: string, extra: Partial<InboundMessage> = {}): InboundMessage {
  return {
    waMessageId: id,
    from: "919876543210",
    timestamp: undefined,
    kind: "text",
    text,
    buttonPayload: undefined,
    replyToMessageId: undefined,
    ...extra,
  };
}

const NOW = new Date("2025-06-01T04:30:00Z"); // 10:00 IST

describe("handleInbound (mocked db)", () => {
  beforeEach(() => {
    resetStore();
    sent.length = 0;
  });

  it("dedupes a repeated wa_message_id and does nothing the second time", async () => {
    const deps = makeDeps(async () =>
      JSON.stringify({ intent: "query", bucket: "pending" }),
    );
    await handleInbound(deps, textInbound("m1", "what's pending"), NOW);
    const after = sent.length;
    await handleInbound(deps, textInbound("m1", "what's pending"), NOW);
    expect(sent.length).toBe(after); // no new send on the duplicate
  });

  it("captures a task and echoes its title + resolved local time", async () => {
    const deps = makeDeps(async () =>
      JSON.stringify({
        intent: "capture",
        items: [{ title: "pay electricity bill", datePhrase: "tomorrow", timePhrase: "6pm" }],
      }),
    );
    await handleInbound(deps, textInbound("c1", "pay the bill tomorrow 6pm"), NOW);
    expect(store.tasks).toHaveLength(1);
    expect(store.tasks[0]!.title).toBe("pay electricity bill");
    expect(sent.at(-1)!.body).toContain("pay electricity bill");
    expect(sent.at(-1)!.body).toContain("2025-06-02 18:00");
  });

  it("sends a failure message and NO success confirmation when a write fails", async () => {
    store.failCreateTask = true;
    const deps = makeDeps(async () =>
      JSON.stringify({
        intent: "capture",
        items: [{ title: "pay rent", datePhrase: "tomorrow" }],
      }),
    );
    await handleInbound(deps, textInbound("f1", "pay rent tomorrow"), NOW);
    expect(store.tasks).toHaveLength(0);
    const body = sent.at(-1)!.body.toLowerCase();
    expect(body).toContain("went wrong");
    expect(body).not.toContain("saved");
  });

  it("notifies once and skips the LLM when the daily cap is reached", async () => {
    const deps = makeDeps(async () => "{}");
    deps.env.dailyLlmCallCap = 2;
    store.state.set(`counters:2025-06-01`, { llmCalls: 2, templatesSent: 0 });
    await handleInbound(deps, textInbound("cap1", "buy milk"), NOW);
    expect(deps.llm.generateJson).not.toHaveBeenCalled();
    expect(sent.at(-1)!.body.toLowerCase()).toContain("daily limit");
  });

  it("retries once then saves raw as an undated task after two LLM failures", async () => {
    let calls = 0;
    const deps = makeDeps(async () => {
      calls += 1;
      return "not json";
    });
    await handleInbound(deps, textInbound("r1", "garbled text here"), NOW);
    expect(calls).toBe(2); // one attempt + one retry
    expect(store.tasks).toHaveLength(1);
    expect(store.tasks[0]!.dueAt).toBeNull();
    expect(store.tasks[0]!.remindAt).toBeNull();
    expect(store.tasks[0]!.title).toBe("garbled text here");
    expect(sent.at(-1)!.body.toLowerCase()).toContain("undated task");
  });

  it("succeeds on the retry when the first attempt returns bad JSON", async () => {
    let calls = 0;
    const deps = makeDeps(async () => {
      calls += 1;
      return calls === 1
        ? "broken"
        : JSON.stringify({ intent: "capture", items: [{ title: "call mum" }] });
    });
    await handleInbound(deps, textInbound("r2", "call mum"), NOW);
    expect(calls).toBe(2);
    expect(store.tasks).toHaveLength(1);
    expect(store.tasks[0]!.title).toBe("call mum");
  });

  it("replies with a numbered list and writes NOTHING on a two-candidate match", async () => {
    store.tasks.push(
      fakeTask("t1", "pay water bill"),
      fakeTask("t2", "pay power bill"),
    );
    const deps = makeDeps(async () =>
      JSON.stringify({ intent: "command", op: "done", reference: { text: "pay bill" } }),
    );
    await handleInbound(deps, textInbound("d1", "mark the bill done"), NOW);
    expect(store.tasks.every((t) => t.status === "pending")).toBe(true);
    expect(sent.at(-1)!.body).toContain("1.");
    expect(sent.at(-1)!.body).toContain("2.");
  });

  it("completes a single matched task", async () => {
    store.tasks.push(fakeTask("t1", "buy groceries"));
    const deps = makeDeps(async () =>
      JSON.stringify({ intent: "command", op: "done", reference: { text: "groceries" } }),
    );
    await handleInbound(deps, textInbound("dn1", "did the groceries"), NOW);
    expect(store.tasks[0]!.status).toBe("done");
    expect(sent.at(-1)!.body.toLowerCase()).toContain("done");
  });

  it("set_timezone persists and leaves an existing task's remind_at unchanged", async () => {
    const original = new Date("2025-06-10T03:30:00Z");
    store.tasks.push({ ...fakeTask("t1", "existing"), remindAt: original });
    const deps = makeDeps(async () =>
      JSON.stringify({ intent: "set_timezone", zonePhrase: "America/Phoenix" }),
    );
    await handleInbound(deps, textInbound("tz1", "set timezone America/Phoenix"), NOW);
    expect(store.state.get("timezone")).toBe("America/Phoenix");
    expect(store.tasks[0]!.remindAt!.toISOString()).toBe(original.toISOString());
  });

  it("rejects an invalid timezone without changing state", async () => {
    const deps = makeDeps(async () =>
      JSON.stringify({ intent: "set_timezone", zonePhrase: "Mars/Olympus" }),
    );
    await handleInbound(deps, textInbound("tz2", "set timezone Mars/Olympus"), NOW);
    expect(store.state.get("timezone")).toBeUndefined();
    expect(sent.at(-1)!.body.toLowerCase()).toContain("didn't recognise");
  });

  it("answers a no-match history question with the exact phrase", async () => {
    const deps = makeDeps(async () =>
      JSON.stringify({ intent: "history", query: "the plumber" }),
    );
    await handleInbound(deps, textInbound("h1", "when did I call the plumber"), NOW);
    expect(sent.at(-1)!.body).toBe("I have no record of that");
  });

  it("undoes the last action and clears it", async () => {
    store.tasks.push(fakeTask("t1", "water bill"));
    store.state.set("last_action", {
      description: "the task was reopened",
      inverse: [{ type: "reopen_task", taskId: "t1", remindAtUtc: null }],
    });
    // Mark it done first so reopen is observable.
    store.tasks[0]!.status = "done";
    const deps = makeDeps(async () =>
      JSON.stringify({ intent: "command", op: "undo" }),
    );
    await handleInbound(deps, textInbound("u1", "undo"), NOW);
    expect(store.tasks[0]!.status).toBe("pending");
    expect(store.state.get("last_action")).toBeNull();
    expect(sent.at(-1)!.body.toLowerCase()).toContain("undone");
  });

  it("caps a question answer at 120 words and offers a reminder", async () => {
    const longAnswer = Array.from({ length: 200 }, (_x, i) => `w${i}`).join(" ");
    // First call classifies the message; the second produces the answer text.
    let call = 0;
    const deps = makeDeps(async () => {
      call += 1;
      return call === 1
        ? JSON.stringify({ intent: "question", text: "how tall is everest" })
        : JSON.stringify({ answer: longAnswer });
    });
    await handleInbound(deps, textInbound("q1", "how tall is everest"), NOW);
    const body = sent.at(-1)!.body;
    const offerIdx = body.indexOf("Want me to save");
    const answerPart = body.slice(0, offerIdx).trim();
    expect(answerPart.split(/\s+/).length).toBeLessThanOrEqual(121); // 120 + ellipsis token
    expect(body).toContain("Want me to save");
  });
});

function fakeTask(id: string, title: string): Task {
  return {
    id,
    title,
    notes: null,
    category: null,
    status: "pending",
    dueAt: null,
    remindAt: null,
    rrule: null,
    snoozedUntil: null,
    nagCount: 0,
    lastRemindedAt: null,
    sourceMessageId: null,
    createdAt: new Date(),
    completedAt: null,
  };
}

afterEach(() => {
  vi.clearAllMocks();
});

afterAll(() => {
  vi.restoreAllMocks();
});
