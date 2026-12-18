import { describe, it, expect } from "vitest";
import { parsedMessageSchema } from "../../../src/core/parse/schema";

describe("parsedMessageSchema", () => {
  it("parses a capture with multiple items and raw phrases", () => {
    const result = parsedMessageSchema.safeParse({
      intent: "capture",
      items: [
        { title: "pay electricity bill", datePhrase: "tomorrow", timePhrase: "6pm" },
        { title: "call mom", recurrencePhrase: "every sunday" },
      ],
    });
    expect(result.success).toBe(true);
    if (result.success && result.data.intent === "capture") {
      expect(result.data.items).toHaveLength(2);
      expect(result.data.items[0]!.datePhrase).toBe("tomorrow");
    }
  });

  it("parses a command with op, reference and params", () => {
    const result = parsedMessageSchema.safeParse({
      intent: "command",
      op: "snooze",
      reference: { text: "the bill" },
      params: { intervalPhrase: "1 hour" },
    });
    expect(result.success).toBe(true);
  });

  it("parses a query bucket", () => {
    const result = parsedMessageSchema.safeParse({
      intent: "query",
      bucket: "overdue",
    });
    expect(result.success).toBe(true);
  });

  it("parses set_timezone, remember, forget, history, question", () => {
    expect(
      parsedMessageSchema.safeParse({ intent: "set_timezone", zonePhrase: "Kolkata" })
        .success,
    ).toBe(true);
    expect(
      parsedMessageSchema.safeParse({ intent: "remember", text: "meter no is 12" })
        .success,
    ).toBe(true);
    expect(
      parsedMessageSchema.safeParse({ intent: "forget", text: "meter no" }).success,
    ).toBe(true);
    expect(
      parsedMessageSchema.safeParse({ intent: "history", query: "did I pay rent" })
        .success,
    ).toBe(true);
    expect(
      parsedMessageSchema.safeParse({ intent: "question", text: "capital of France?" })
        .success,
    ).toBe(true);
  });

  it("rejects an unknown intent with a usable error", () => {
    const result = parsedMessageSchema.safeParse({ intent: "frobnicate" });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.length).toBeGreaterThan(0);
    }
  });

  it("rejects a capture with no items", () => {
    const result = parsedMessageSchema.safeParse({ intent: "capture", items: [] });
    expect(result.success).toBe(false);
  });

  it("rejects an invalid query bucket", () => {
    const result = parsedMessageSchema.safeParse({
      intent: "query",
      bucket: "next_year",
    });
    expect(result.success).toBe(false);
  });

  it("rejects a command with an invalid op", () => {
    const result = parsedMessageSchema.safeParse({ intent: "command", op: "nuke" });
    expect(result.success).toBe(false);
  });
});
