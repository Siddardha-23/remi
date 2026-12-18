import { describe, it, expect } from "vitest";
import { nextNag } from "../../../src/core/nag/index";

const FIRST = new Date("2025-06-01T09:00:00Z");
const h = (n: number): Date => new Date(FIRST.getTime() + n * 3_600_000);

describe("nextNag", () => {
  it("stops immediately when the owner responded", () => {
    const r = nextNag({
      firstReminderAt: FIRST,
      nagCount: 1,
      respondedSinceLastReminder: true,
      now: h(2),
    });
    expect(r).toEqual({ kind: "stop", reason: "responded" });
  });

  it("waits before the first nag is due (+1h)", () => {
    const r = nextNag({
      firstReminderAt: FIRST,
      nagCount: 0,
      respondedSinceLastReminder: false,
      now: h(0.5),
    });
    expect(r.kind).toBe("wait");
    if (r.kind === "wait") {
      expect(r.nextNagAt.toISOString()).toBe(h(1).toISOString());
    }
  });

  it("fires nag #1 at +1h", () => {
    const r = nextNag({
      firstReminderAt: FIRST,
      nagCount: 0,
      respondedSinceLastReminder: false,
      now: h(1),
    });
    expect(r).toEqual({ kind: "nag", nagNumber: 1 });
  });

  it("fires nag #2 at +3h", () => {
    const r = nextNag({
      firstReminderAt: FIRST,
      nagCount: 1,
      respondedSinceLastReminder: false,
      now: h(3),
    });
    expect(r).toEqual({ kind: "nag", nagNumber: 2 });
  });

  it("fires nag #3 at +5h", () => {
    const r = nextNag({
      firstReminderAt: FIRST,
      nagCount: 2,
      respondedSinceLastReminder: false,
      now: h(5),
    });
    expect(r).toEqual({ kind: "nag", nagNumber: 3 });
  });

  it("suppresses a 4th nag and marks overdue once the cap is reached", () => {
    const r = nextNag({
      firstReminderAt: FIRST,
      nagCount: 3,
      respondedSinceLastReminder: false,
      now: h(9),
    });
    expect(r).toEqual({ kind: "overdue" });
  });
});
