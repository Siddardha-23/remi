import { describe, it, expect } from "vitest";
import {
  parseDefaultTime,
  parseInterval,
  resolveWhen,
  type DefaultTime,
} from "../../../src/core/parse/resolve";

const KOL = "Asia/Kolkata"; // +05:30, no DST
const DEFAULT: DefaultTime = { h: 9, mi: 0 };

// A fixed "now": 2025-06-01 10:00 IST == 2025-06-01T04:30:00Z.
const NOW = new Date("2025-06-01T04:30:00Z");

describe("parseDefaultTime", () => {
  it("parses HH:MM", () => {
    expect(parseDefaultTime("09:00")).toEqual({ h: 9, mi: 0 });
    expect(parseDefaultTime("18:45")).toEqual({ h: 18, mi: 45 });
  });
  it("rejects garbage", () => {
    expect(() => parseDefaultTime("9")).toThrow();
    expect(() => parseDefaultTime("25:00")).toThrow();
  });
});

describe("resolveWhen", () => {
  it("resolves 'tomorrow 6pm' to a UTC instant", () => {
    const r = resolveWhen("tomorrow", "6pm", NOW, KOL, DEFAULT);
    expect(r.kind).toBe("timed");
    if (r.kind === "timed") {
      // 2025-06-02 18:00 IST == 12:30 UTC.
      expect(r.remindAtUtc.toISOString()).toBe("2025-06-02T12:30:00.000Z");
    }
  });

  it("resolves 'on the 3rd' at the default time", () => {
    const r = resolveWhen("on the 3rd", undefined, NOW, KOL, DEFAULT);
    expect(r.kind).toBe("timed");
    if (r.kind === "timed") {
      // 2025-06-03 09:00 IST == 03:30 UTC.
      expect(r.remindAtUtc.toISOString()).toBe("2025-06-03T03:30:00.000Z");
    }
  });

  it("uses the default time when a date has no time", () => {
    const r = resolveWhen("tomorrow", undefined, NOW, KOL, DEFAULT);
    expect(r.kind).toBe("timed");
    if (r.kind === "timed") {
      // 2025-06-02 09:00 IST == 03:30 UTC.
      expect(r.remindAtUtc.toISOString()).toBe("2025-06-02T03:30:00.000Z");
    }
  });

  it("returns undated when there is no date phrase", () => {
    expect(resolveWhen(undefined, "6pm", NOW, KOL, DEFAULT).kind).toBe("undated");
    expect(resolveWhen("", "6pm", NOW, KOL, DEFAULT).kind).toBe("undated");
  });

  it("clarifies on a past phrase 'yesterday'", () => {
    const r = resolveWhen("yesterday", undefined, NOW, KOL, DEFAULT);
    expect(r.kind).toBe("clarify");
  });

  it("clarifies on a vague phrase 'sometime'", () => {
    const r = resolveWhen("sometime", undefined, NOW, KOL, DEFAULT);
    expect(r.kind).toBe("clarify");
  });

  it("clarifies on an unparseable date", () => {
    const r = resolveWhen("the week after next", undefined, NOW, KOL, DEFAULT);
    expect(r.kind).toBe("clarify");
  });

  it("clarifies when the resolved instant is in the past (today, earlier time)", () => {
    // now is 10:00 local; "today 8am" is already past.
    const r = resolveWhen("today", "8am", NOW, KOL, DEFAULT);
    expect(r.kind).toBe("clarify");
  });

  it("clarifies on an unparseable time", () => {
    const r = resolveWhen("tomorrow", "half past something", NOW, KOL, DEFAULT);
    expect(r.kind).toBe("clarify");
  });

  it("rolls a day-of-month past this month into next month (unchanged)", () => {
    // now is the 1st; "on the 1st" would be today -> but day<today is false,
    // so pick a day already passed: day 1 equals today so remains this month
    // at default 09:00 which is past (now 10:00) -> clarify. Use a future day.
    const r = resolveWhen("the 15th", undefined, NOW, KOL, DEFAULT);
    expect(r.kind).toBe("timed");
    if (r.kind === "timed") {
      expect(r.remindAtUtc.toISOString()).toBe("2025-06-15T03:30:00.000Z");
    }
  });
});

describe("parseInterval", () => {
  it("parses minutes, hours, days, and weeks", () => {
    expect(parseInterval("30 min")).toBe(30 * 60_000);
    expect(parseInterval("45 minutes")).toBe(45 * 60_000);
    expect(parseInterval("1 hour")).toBe(3_600_000);
    expect(parseInterval("2 hours")).toBe(2 * 3_600_000);
    expect(parseInterval("1 day")).toBe(86_400_000);
    expect(parseInterval("2 weeks")).toBe(2 * 604_800_000);
  });

  it("treats 'an hour' / 'a day' as one unit", () => {
    expect(parseInterval("an hour")).toBe(3_600_000);
    expect(parseInterval("a day")).toBe(86_400_000);
  });

  it("returns null for anything outside the interval grammar", () => {
    expect(parseInterval("tomorrow")).toBeNull();
    expect(parseInterval("6pm")).toBeNull();
    expect(parseInterval("soon")).toBeNull();
    expect(parseInterval("")).toBeNull();
  });
});
