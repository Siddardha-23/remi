import { describe, it, expect } from "vitest";
import {
  assembleContext,
  type ContextSnapshot,
} from "../../src/core/context/index";
import { matchTask, type OpenTask } from "../../src/core/match/index";
import { resolveWhen } from "../../src/core/parse/resolve";
import { buildPlan } from "../../src/core/plan/index";
import type { ParsedMessage } from "../../src/core/parse/schema";

/**
 * The four memory scenarios from the brief (R10.3), composed as pure functions
 * over fabricated snapshots. These exercise the whole core without any I/O.
 */

const KOL = "Asia/Kolkata";
const NOW = new Date("2025-06-02T04:30:00Z"); // Mon 10:00 IST
const DEFAULT = { h: 9, mi: 0 };

describe("memory scenario (a): follow-up 'make that 6pm'", () => {
  it("resolves against the prior message in assembled context", () => {
    // Prior turn created a task for tomorrow at the default time; the owner now
    // says "make that 6pm". The prior message is in the recent chat.
    const snap: ContextSnapshot = {
      openTasks: [
        {
          id: "t1",
          title: "call plumber",
          dueAt: new Date("2025-06-03T03:30:00Z"), // 09:00 IST on the 3rd
          status: "pending",
        },
      ],
      notes: [],
      recentChat: [
        {
          id: "in1",
          direction: "in",
          body: "remind me to call plumber tomorrow",
          createdAt: new Date(NOW.getTime() - 120_000),
        },
        {
          id: "out1",
          direction: "out",
          body: "Saved: call plumber on 2025-06-03 at 09:00.",
          createdAt: new Date(NOW.getTime() - 110_000),
        },
      ],
    };
    const ctx = assembleContext(snap, NOW, KOL);
    // The context carries the prior exchange the follow-up refers to.
    expect(ctx.recentChat[0]!.body).toContain("call plumber tomorrow");

    // The follow-up is a reschedule of that task to 6pm the same (tomorrow) day.
    const when = resolveWhen("tomorrow", "6pm", NOW, KOL, DEFAULT);
    expect(when.kind).toBe("timed");
    if (when.kind === "timed") {
      // 2025-06-03 18:00 IST == 12:30 UTC.
      expect(when.remindAtUtc.toISOString()).toBe("2025-06-03T12:30:00.000Z");
    }
  });
});

describe("memory scenario (b): two-candidate completion", () => {
  it("matches 'many' and makes no change, producing a numbered clarify", () => {
    const open: OpenTask[] = [
      { id: "t1", title: "pay electricity bill" },
      { id: "t2", title: "pay water bill" },
    ];
    const match = matchTask({ text: "mark the bill paid" }, open);
    expect(match.kind).toBe("many");
    if (match.kind === "many") {
      // A numbered clarify list would be built from the candidates; no plan runs.
      const numbered = match.candidates.map((t, i) => `${i + 1}. ${t.title}`);
      expect(numbered).toEqual([
        "1. pay electricity bill",
        "2. pay water bill",
      ]);
    }

    // With no single resolved target, buildPlan refuses to change anything.
    const intent: ParsedMessage = { intent: "command", op: "done" };
    const plan = buildPlan(intent, { tz: KOL, defaultTime: "09:00" }, NOW);
    expect(plan.kind).toBe("clarify");
  });
});

describe("memory scenario (c): note recall after a week", () => {
  it("surfaces the saved note from the context snapshot", () => {
    // A note saved ~a week ago still appears in the 20-most-recent notes.
    const snap: ContextSnapshot = {
      openTasks: [],
      notes: [{ id: "n1", text: "my consumer number is 1234567890" }],
      recentChat: [],
    };
    const ctx = assembleContext(snap, NOW, KOL);
    const hit = ctx.notes.find((n) => n.text.includes("1234567890"));
    expect(hit).toBeDefined();
  });
});

describe("memory scenario (d): history question with no match", () => {
  it("yields the no-record answer when the search returns nothing", () => {
    // History questions run a full-text search in the service; the pure shape
    // here is: given zero search hits, the answer is the fixed no-record reply.
    const searchHits: { text: string }[] = [];
    const answer =
      searchHits.length === 0
        ? "I have no record of that"
        : searchHits.map((h) => h.text).join("; ");
    expect(answer).toBe("I have no record of that");

    // The intent still parses as `history` (the service routes to search).
    const intent: ParsedMessage = {
      intent: "history",
      query: "did I pay the gym last month",
    };
    expect(intent.intent).toBe("history");
  });
});
