import { describe, it, expect } from "vitest";
import {
  assembleContext,
  estimateTokens,
  TOKEN_BUDGET,
  type ContextMessage,
  type ContextSnapshot,
} from "../../../src/core/context/index";

const KOL = "Asia/Kolkata";
const NOW = new Date("2025-06-02T04:30:00Z"); // Mon 2025-06-02 10:00 IST

function msg(id: string, min: number, body: string): ContextMessage {
  return {
    id,
    direction: id.startsWith("in") ? "in" : "out",
    body,
    createdAt: new Date(NOW.getTime() - min * 60_000),
  };
}

describe("estimateTokens", () => {
  it("is ceil(chars/4)", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
  });
});

describe("assembleContext", () => {
  it("builds the header in local time with weekday", () => {
    const snap: ContextSnapshot = { openTasks: [], notes: [], recentChat: [] };
    const ctx = assembleContext(snap, NOW, KOL);
    expect(ctx.header).toEqual({
      localDate: "2025-06-02",
      localTime: "10:00",
      weekday: "Monday",
      timezone: KOL,
    });
  });

  it("orders open tasks nearest-due first, nulls last, capped at 30", () => {
    const snap: ContextSnapshot = {
      openTasks: [
        { id: "a", title: "A", dueAt: null, status: "pending" },
        { id: "b", title: "B", dueAt: new Date("2025-06-05T00:00:00Z"), status: "pending" },
        { id: "c", title: "C", dueAt: new Date("2025-06-03T00:00:00Z"), status: "pending" },
      ],
      notes: [],
      recentChat: [],
    };
    const ctx = assembleContext(snap, NOW, KOL);
    expect(ctx.openTasks.map((t) => t.id)).toEqual(["c", "b", "a"]);
  });

  it("orders recent chat oldest-first and keeps the newest 10", () => {
    const chat: ContextMessage[] = [];
    for (let i = 0; i < 14; i++) {
      chat.push(msg(`in${i}`, 14 - i, `message ${i}`));
    }
    const snap: ContextSnapshot = { openTasks: [], notes: [], recentChat: chat };
    const ctx = assembleContext(snap, NOW, KOL);
    expect(ctx.recentChat).toHaveLength(10);
    // Oldest-first: ids 4..13.
    expect(ctx.recentChat[0]!.id).toBe("in4");
    expect(ctx.recentChat.at(-1)!.id).toBe("in13");
  });

  it("truncates recent chat oldest-first when over budget, retaining fixed parts", () => {
    const big = "x".repeat(4 * (TOKEN_BUDGET + 50)); // one message alone exceeds budget
    const chat: ContextMessage[] = [
      msg("in0", 5, big),
      msg("in1", 1, "keep me small"),
    ];
    const snap: ContextSnapshot = {
      openTasks: [{ id: "t", title: "pay bill", dueAt: null, status: "pending" }],
      notes: [{ id: "n", text: "meter number is 12" }],
      recentChat: chat,
    };
    const ctx = assembleContext(snap, NOW, KOL);
    // The oversized oldest message was dropped; the newer small one remains.
    expect(ctx.recentChat.map((m) => m.id)).toEqual(["in1"]);
    // Fixed parts retained.
    expect(ctx.openTasks).toHaveLength(1);
    expect(ctx.notes).toHaveLength(1);
    expect(ctx.estimatedTokens).toBeLessThanOrEqual(TOKEN_BUDGET);
  });

  it("retains the reply quote and its task", () => {
    const snap: ContextSnapshot = {
      openTasks: [],
      notes: [],
      recentChat: [],
      replyQuote: {
        message: msg("in9", 30, "remind me at 5pm"),
        task: { id: "tq", title: "dentist", dueAt: null, status: "pending" },
      },
    };
    const ctx = assembleContext(snap, NOW, KOL);
    expect(ctx.replyQuote).toBeDefined();
    expect(ctx.replyQuote!.task!.id).toBe("tq");
  });
});
