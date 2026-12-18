import { describe, it, expect } from "vitest";
import {
  applyQuietHours,
  computeRemindAt,
  isDigestReached,
  isReviewReached,
} from "../../../src/core/schedule/index";

const KOL = "Asia/Kolkata"; // +05:30, no DST
const NOW = new Date("2025-06-01T04:30:00Z"); // 10:00 IST

describe("computeRemindAt", () => {
  it("returns null for an undated task", () => {
    expect(computeRemindAt(null, NOW, KOL, { h: 9, mi: 0 })).toBeNull();
  });

  it("returns the due instant when a time is set", () => {
    // 2025-06-02 18:00 IST == 12:30 UTC.
    const due = new Date("2025-06-02T12:30:00Z");
    const r = computeRemindAt(due, NOW, KOL, { h: 9, mi: 0 });
    expect(r!.toISOString()).toBe("2025-06-02T12:30:00.000Z");
  });

  it("uses the default time when the due instant is midnight-local (date only)", () => {
    // 2025-06-02 00:00 IST == 2025-06-01T18:30:00Z.
    const dueMidnight = new Date("2025-06-01T18:30:00Z");
    const r = computeRemindAt(dueMidnight, NOW, KOL, { h: 9, mi: 0 });
    // -> 2025-06-02 09:00 IST == 03:30 UTC.
    expect(r!.toISOString()).toBe("2025-06-02T03:30:00.000Z");
  });
});

describe("applyQuietHours", () => {
  it("shifts a 23:30-local send to 07:00 the next local day", () => {
    // 2025-06-01 23:30 IST == 18:00 UTC.
    const sendAt = new Date("2025-06-01T18:00:00Z");
    const r = applyQuietHours(sendAt, KOL);
    // -> 2025-06-02 07:00 IST == 01:30 UTC.
    expect(r.toISOString()).toBe("2025-06-02T01:30:00.000Z");
  });

  it("shifts an early-morning (03:00-local) send to 07:00 same local day", () => {
    // 2025-06-01 03:00 IST == 2025-05-31T21:30:00Z.
    const sendAt = new Date("2025-05-31T21:30:00Z");
    const r = applyQuietHours(sendAt, KOL);
    // -> 2025-06-01 07:00 IST == 01:30 UTC.
    expect(r.toISOString()).toBe("2025-06-01T01:30:00.000Z");
  });

  it("leaves a daytime send unchanged", () => {
    // 2025-06-01 10:00 IST == 04:30 UTC.
    const sendAt = new Date("2025-06-01T04:30:00Z");
    expect(applyQuietHours(sendAt, KOL).toISOString()).toBe(
      "2025-06-01T04:30:00.000Z",
    );
  });
});

describe("isDigestReached / isReviewReached", () => {
  it("digest is reached at 07:31 local, not at 07:29", () => {
    // 07:31 IST == 02:01 UTC.
    expect(isDigestReached(new Date("2025-06-01T02:01:00Z"), KOL)).toBe(true);
    // 07:29 IST == 01:59 UTC.
    expect(isDigestReached(new Date("2025-06-01T01:59:00Z"), KOL)).toBe(false);
  });

  it("review is reached at 20:31 local, not at 20:29", () => {
    // 20:31 IST == 15:01 UTC.
    expect(isReviewReached(new Date("2025-06-01T15:01:00Z"), KOL)).toBe(true);
    // 20:29 IST == 14:59 UTC.
    expect(isReviewReached(new Date("2025-06-01T14:59:00Z"), KOL)).toBe(false);
  });
});
