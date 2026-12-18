import { describe, it, expect } from "vitest";
import {
  toLocalParts,
  localDateTimeToUtc,
  localDayKey,
  isInQuietHours,
  isMinuteReached,
  isValidTimezone,
} from "../../src/lib/time";

const NY = "America/New_York";
const KOL = "Asia/Kolkata"; // +05:30, no DST

describe("toLocalParts", () => {
  it("renders Asia/Kolkata (+05:30) wall-clock from a UTC instant", () => {
    // 2025-06-01T00:00:00Z -> 05:30 local.
    const p = toLocalParts(new Date("2025-06-01T00:00:00Z"), KOL);
    expect(p).toMatchObject({ y: 2025, mo: 6, d: 1, h: 5, mi: 30 });
  });

  it("reflects EST vs EDT for New York", () => {
    // Winter: UTC-5. 12:00Z -> 07:00 EST.
    expect(toLocalParts(new Date("2025-01-15T12:00:00Z"), NY).h).toBe(7);
    // Summer: UTC-4. 12:00Z -> 08:00 EDT.
    expect(toLocalParts(new Date("2025-07-15T12:00:00Z"), NY).h).toBe(8);
  });
});

describe("localDateTimeToUtc", () => {
  it("resolves Asia/Kolkata wall-clock to UTC (fixed +05:30)", () => {
    const utc = localDateTimeToUtc(
      { y: 2025, mo: 6, d: 1, h: 9, mi: 0 },
      KOL,
    );
    // 09:00 IST == 03:30 UTC.
    expect(utc.toISOString()).toBe("2025-06-01T03:30:00.000Z");
  });

  it("uses EST offset before spring-forward", () => {
    // 2025-03-09 01:30 EST (before 02:00 gap) -> 06:30 UTC (UTC-5).
    const utc = localDateTimeToUtc(
      { y: 2025, mo: 3, d: 9, h: 1, mi: 30 },
      NY,
    );
    expect(utc.toISOString()).toBe("2025-03-09T06:30:00.000Z");
  });

  it("uses EDT offset after spring-forward", () => {
    // 2025-03-09 03:30 EDT (after 03:00) -> 07:30 UTC (UTC-4).
    const utc = localDateTimeToUtc(
      { y: 2025, mo: 3, d: 9, h: 3, mi: 30 },
      NY,
    );
    expect(utc.toISOString()).toBe("2025-03-09T07:30:00.000Z");
  });

  it("round-trips a post-DST local time back to the same wall clock", () => {
    const utc = localDateTimeToUtc(
      { y: 2025, mo: 7, d: 15, h: 14, mi: 45 },
      NY,
    );
    const back = toLocalParts(utc, NY);
    expect(back).toMatchObject({ y: 2025, mo: 7, d: 15, h: 14, mi: 45 });
  });
});

describe("localDayKey", () => {
  it("uses the local day, not the UTC day", () => {
    // 2025-06-01T22:00:00Z is 2025-06-02 03:30 IST.
    expect(localDayKey(new Date("2025-06-01T22:00:00Z"), KOL)).toBe(
      "2025-06-02",
    );
  });
});

describe("isInQuietHours", () => {
  it("is quiet at 22:00 and 06:59 local, awake at 07:00 and 21:59", () => {
    // Kolkata: pick UTC instants that map to the target local hours.
    // 22:00 IST == 16:30 UTC.
    expect(isInQuietHours(new Date("2025-06-01T16:30:00Z"), KOL)).toBe(true);
    // 06:30 IST == 01:00 UTC.
    expect(isInQuietHours(new Date("2025-06-01T01:00:00Z"), KOL)).toBe(true);
    // 07:00 IST == 01:30 UTC.
    expect(isInQuietHours(new Date("2025-06-01T01:30:00Z"), KOL)).toBe(false);
    // 21:59 IST == 16:29 UTC.
    expect(isInQuietHours(new Date("2025-06-01T16:29:00Z"), KOL)).toBe(false);
  });
});

describe("isMinuteReached", () => {
  it("is true at or after the local HH:MM on the same day", () => {
    // digest 07:30. 07:30 IST == 02:00 UTC.
    expect(
      isMinuteReached(new Date("2025-06-01T02:00:00Z"), KOL, { h: 7, mi: 30 }),
    ).toBe(true);
    // 07:25 IST == 01:55 UTC -> not reached.
    expect(
      isMinuteReached(new Date("2025-06-01T01:55:00Z"), KOL, { h: 7, mi: 30 }),
    ).toBe(false);
    // review 20:30 reached later that day: 21:00 IST == 15:30 UTC.
    expect(
      isMinuteReached(new Date("2025-06-01T15:30:00Z"), KOL, { h: 20, mi: 30 }),
    ).toBe(true);
  });
});

describe("isValidTimezone", () => {
  it("accepts real IANA zones", () => {
    expect(isValidTimezone("America/Phoenix")).toBe(true);
    expect(isValidTimezone("Asia/Kolkata")).toBe(true);
    expect(isValidTimezone("UTC")).toBe(true);
  });

  it("rejects garbage zones", () => {
    expect(isValidTimezone("Not/AZone")).toBe(false);
    expect(isValidTimezone("")).toBe(false);
  });
});
