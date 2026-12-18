import { describe, it, expect } from "vitest";
import {
  nextOccurrence,
  recurrencePhraseToRRule,
} from "../../../src/core/recurrence/index";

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

describe("recurrencePhraseToRRule", () => {
  const dtstart = new Date("2025-06-02T12:30:00Z");

  it("maps daily phrases to FREQ=DAILY and round-trips through nextOccurrence", () => {
    for (const phrase of ["every day", "daily"]) {
      const rule = recurrencePhraseToRRule(phrase, dtstart);
      expect(rule).not.toBeNull();
      expect(rule!).toContain("FREQ=DAILY");
      // The next occurrence after dtstart is the following day, same time.
      expect(nextOccurrence(rule!, dtstart)!.toISOString()).toBe(
        "2025-06-03T12:30:00.000Z",
      );
    }
  });

  it("maps weekly / monthly / yearly phrases", () => {
    expect(recurrencePhraseToRRule("every week", dtstart)!).toContain(
      "FREQ=WEEKLY",
    );
    expect(recurrencePhraseToRRule("weekly", dtstart)!).toContain("FREQ=WEEKLY");
    expect(recurrencePhraseToRRule("every month", dtstart)!).toContain(
      "FREQ=MONTHLY",
    );
    expect(recurrencePhraseToRRule("monthly", dtstart)!).toContain(
      "FREQ=MONTHLY",
    );
    expect(recurrencePhraseToRRule("every year", dtstart)!).toContain(
      "FREQ=YEARLY",
    );
    expect(recurrencePhraseToRRule("yearly", dtstart)!).toContain("FREQ=YEARLY");
  });

  it("maps 'every <weekday>' to a weekly rule on that day", () => {
    const rule = recurrencePhraseToRRule("every monday", dtstart);
    expect(rule).not.toBeNull();
    expect(rule!).toContain("FREQ=WEEKLY");
    expect(rule!).toContain("BYDAY=MO");
  });

  it("returns null for an unrecognised phrase", () => {
    expect(recurrencePhraseToRRule("every other tuesday", dtstart)).toBeNull();
    expect(recurrencePhraseToRRule("sometimes", dtstart)).toBeNull();
    expect(recurrencePhraseToRRule("", dtstart)).toBeNull();
  });
});
