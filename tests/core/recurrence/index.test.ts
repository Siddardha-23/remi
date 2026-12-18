import { describe, it, expect } from "vitest";
import { nextOccurrence } from "../../../src/core/recurrence/index";

describe("nextOccurrence", () => {
  it("advances a monthly 'on the 1st' rule across a month boundary", () => {
    const rule =
      "DTSTART:20250101T090000Z\nRRULE:FREQ=MONTHLY;BYMONTHDAY=1";
    // Last due was 2025-01-01; next occurrence is 2025-02-01.
    const next = nextOccurrence(rule, new Date("2025-01-01T09:00:00Z"));
    expect(next).not.toBeNull();
    expect(next!.toISOString()).toBe("2025-02-01T09:00:00.000Z");
  });

  it("advances a weekly rule across a month boundary", () => {
    // Weekly on Friday, starting 2025-01-03 (a Friday).
    const rule = "DTSTART:20250103T090000Z\nRRULE:FREQ=WEEKLY;BYDAY=FR";
    // Last due 2025-01-31 (Fri); next is 2025-02-07.
    const next = nextOccurrence(rule, new Date("2025-01-31T09:00:00Z"));
    expect(next).not.toBeNull();
    expect(next!.toISOString()).toBe("2025-02-07T09:00:00.000Z");
  });

  it("excludes the lastDue instant itself", () => {
    const rule = "DTSTART:20250101T090000Z\nRRULE:FREQ=DAILY";
    const next = nextOccurrence(rule, new Date("2025-01-01T09:00:00Z"));
    expect(next!.toISOString()).toBe("2025-01-02T09:00:00.000Z");
  });

  it("returns null when a bounded rule has no further occurrence", () => {
    const rule =
      "DTSTART:20250101T090000Z\nRRULE:FREQ=DAILY;COUNT=2";
    // Occurrences: Jan 1 and Jan 2 only. Nothing after Jan 2.
    const next = nextOccurrence(rule, new Date("2025-01-02T09:00:00Z"));
    expect(next).toBeNull();
  });
});
