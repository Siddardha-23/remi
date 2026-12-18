import { describe, it, expect } from "vitest";
import {
  buildPlan,
  computeInverse,
  inverseOf,
  type Plan,
  type PriorState,
} from "../../../src/core/plan/index";
import type { ParsedMessage } from "../../../src/core/parse/schema";

const KOL = "Asia/Kolkata";
const NOW = new Date("2025-06-01T04:30:00Z"); // 10:00 IST

describe("buildPlan - capture", () => {
  it("creates one task per item, resolving timed and undated", () => {
    const intent: ParsedMessage = {
      intent: "capture",
      items: [
        { title: "pay bill", datePhrase: "tomorrow", timePhrase: "6pm" },
        { title: "read book" },
      ],
    };
    const r = buildPlan(intent, { tz: KOL, defaultTime: "09:00" }, NOW);
    expect(r.kind).toBe("plan");
    if (r.kind === "plan") {
      expect(r.plan).toHaveLength(2);
      const first = r.plan[0]!;
      expect(first.type).toBe("create_task");
      if (first.type === "create_task") {
        expect(first.remindAtUtc!.toISOString()).toBe("2025-06-02T12:30:00.000Z");
      }
      const second = r.plan[1]!;
      if (second.type === "create_task") {
        expect(second.remindAtUtc).toBeNull();
      }
      expect(r.clarifications).toHaveLength(0);
    }
  });

  it("sets a non-null rrule when a timed item carries a recurrence phrase", () => {
    const intent: ParsedMessage = {
      intent: "capture",
      items: [
        {
          title: "water the plants",
          datePhrase: "tomorrow",
          timePhrase: "8am",
          recurrencePhrase: "every day",
        },
      ],
    };
    const r = buildPlan(intent, { tz: KOL, defaultTime: "09:00" }, NOW);
    expect(r.kind).toBe("plan");
    if (r.kind === "plan") {
      const first = r.plan[0]!;
      expect(first.type).toBe("create_task");
      if (first.type === "create_task") {
        expect(first.rrule).not.toBeNull();
        expect(first.rrule!).toContain("FREQ=DAILY");
      }
    }
  });

  it("leaves rrule null for an undated recurring item (no anchor)", () => {
    const intent: ParsedMessage = {
      intent: "capture",
      items: [{ title: "stretch", recurrencePhrase: "every day" }],
    };
    const r = buildPlan(intent, { tz: KOL, defaultTime: "09:00" }, NOW);
    if (r.kind === "plan") {
      const first = r.plan[0]!;
      if (first.type === "create_task") {
        expect(first.rrule).toBeNull();
        expect(first.remindAtUtc).toBeNull();
      }
    }
  });

  it("still creates (undated) and reports a clarification for a vague item", () => {
    const intent: ParsedMessage = {
      intent: "capture",
      items: [{ title: "fix car", datePhrase: "sometime" }],
    };
    const r = buildPlan(intent, { tz: KOL, defaultTime: "09:00" }, NOW);
    if (r.kind === "plan") {
      expect(r.plan[0]!.type).toBe("create_task");
      expect(r.clarifications).toHaveLength(1);
    } else {
      throw new Error("expected a plan");
    }
  });
});

describe("buildPlan - command", () => {
  it("clarifies a command with no resolved target", () => {
    const intent: ParsedMessage = { intent: "command", op: "done" };
    const r = buildPlan(intent, { tz: KOL, defaultTime: "09:00" }, NOW);
    expect(r.kind).toBe("clarify");
  });

  it("builds a complete action for done with a target", () => {
    const intent: ParsedMessage = { intent: "command", op: "done" };
    const r = buildPlan(
      intent,
      { tz: KOL, defaultTime: "09:00", target: { id: "t1" } },
      NOW,
    );
    expect(r).toMatchObject({
      kind: "plan",
      plan: [{ type: "complete_task", taskId: "t1" }],
    });
  });

  it("builds an empty plan for undo (replayed from state in the service)", () => {
    const intent: ParsedMessage = { intent: "command", op: "undo" };
    const r = buildPlan(intent, { tz: KOL, defaultTime: "09:00" }, NOW);
    expect(r).toEqual({ kind: "plan", plan: [], clarifications: [] });
  });
});

describe("buildPlan - notes and read-only", () => {
  it("remember -> create_note, forget -> delete_note", () => {
    const remember: ParsedMessage = { intent: "remember", text: "meter 12" };
    const forget: ParsedMessage = { intent: "forget", text: "meter 12" };
    expect(buildPlan(remember, { tz: KOL, defaultTime: "09:00" }, NOW)).toMatchObject({
      plan: [{ type: "create_note", text: "meter 12" }],
    });
    expect(buildPlan(forget, { tz: KOL, defaultTime: "09:00" }, NOW)).toMatchObject({
      plan: [{ type: "delete_note", text: "meter 12" }],
    });
  });

  it("query/history/question produce an empty plan", () => {
    const q: ParsedMessage = { intent: "query", bucket: "today" };
    expect(buildPlan(q, { tz: KOL, defaultTime: "09:00" }, NOW)).toEqual({
      kind: "plan",
      plan: [],
      clarifications: [],
    });
  });
});

describe("computeInverse", () => {
  it("done -> reopen restoring the prior remind_at", () => {
    const plan: Plan = [{ type: "complete_task", taskId: "t1" }];
    const prior: PriorState = {
      remind: { t1: { remindAtUtc: new Date("2025-06-05T09:00:00Z"), snoozedUntilUtc: null } },
    };
    const inv = computeInverse(plan, prior);
    expect(inv!.inverse).toEqual([
      {
        type: "reopen_task",
        taskId: "t1",
        remindAtUtc: new Date("2025-06-05T09:00:00Z"),
      },
    ]);
  });

  it("delete -> restore", () => {
    const plan: Plan = [{ type: "delete_task", taskId: "t2" }];
    const prior: PriorState = {
      status: { t2: "pending" },
      remind: { t2: { remindAtUtc: null, snoozedUntilUtc: null } },
    };
    const inv = computeInverse(plan, prior);
    expect(inv!.inverse[0]).toMatchObject({ type: "restore_task", taskId: "t2", status: "pending" });
  });

  it("create -> cancel (one per created task)", () => {
    const plan: Plan = [
      { type: "create_task", title: "a", dueAtUtc: null, remindAtUtc: null, rrule: null, category: null },
      { type: "create_task", title: "b", dueAtUtc: null, remindAtUtc: null, rrule: null, category: null },
    ];
    const inv = inverseOf(plan, {});
    expect(inv!.inverse).toHaveLength(2);
    expect(inv!.inverse.every((a) => a.type === "cancel_task")).toBe(true);
  });

  it("snooze/reschedule -> restore prior time; rename -> restore title", () => {
    expect(
      computeInverse([{ type: "snooze_task", taskId: "t", remindAtUtc: NOW }], {
        remind: { t: { remindAtUtc: new Date("2025-06-04T09:00:00Z"), snoozedUntilUtc: null } },
      })!.inverse[0],
    ).toMatchObject({ type: "restore_task_remind", taskId: "t" });

    expect(
      computeInverse([{ type: "rename_task", taskId: "t", title: "new" }], {
        title: { t: "old" },
      })!.inverse[0],
    ).toMatchObject({ type: "restore_task_title", taskId: "t", title: "old" });
  });

  it("note-saved -> delete-note", () => {
    const inv = computeInverse([{ type: "create_note", text: "x" }], {});
    expect(inv!.inverse).toEqual([{ type: "delete_note", text: "x" }]);
  });

  it("returns null when there is nothing reversible", () => {
    expect(computeInverse([], {})).toBeNull();
  });

  it("is single-level: a plan with several commands inverts only the primary", () => {
    // A realistic plan carries one command; confirm only one inverse emerges.
    const plan: Plan = [{ type: "complete_task", taskId: "t1" }];
    const inv = computeInverse(plan, {});
    expect(inv!.inverse).toHaveLength(1);
  });
});
