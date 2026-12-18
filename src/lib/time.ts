/**
 * Pure timezone math (Phase 2.1; R2.2, R3.4). All functions take an IANA
 * timezone plus an explicit Date, use the built-in Intl APIs only (no tz
 * dependency), store/return UTC Dates, and are deterministic. No real clock.
 */

export interface LocalParts {
  y: number;
  mo: number; // 1-12
  d: number; // 1-31
  h: number; // 0-23
  mi: number; // 0-59
  s: number; // 0-59
}

export interface LocalWallClock {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
}

export interface LocalTimeOfDay {
  h: number;
  mi: number;
}

const QUIET_START_HOUR = 22; // 22:00 inclusive
const QUIET_END_HOUR = 7; // 07:00 exclusive

function partsFormatter(tz: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

/** Break a UTC Date into local wall-clock parts for the given IANA zone. */
export function toLocalParts(date: Date, tz: string): LocalParts {
  const map: Record<string, string> = {};
  for (const part of partsFormatter(tz).formatToParts(date)) {
    if (part.type !== "literal") {
      map[part.type] = part.value;
    }
  }
  let hour = Number(map.hour);
  // Intl can emit "24" for midnight with hour12:false in some engines.
  if (hour === 24) {
    hour = 0;
  }
  return {
    y: Number(map.year),
    mo: Number(map.month),
    d: Number(map.day),
    h: hour,
    mi: Number(map.minute),
    s: Number(map.second),
  };
}

/**
 * Offset (ms) of `tz` at the instant `date`: localWallClock - UTC. Positive east
 * of UTC. Computed by formatting the instant as if it were UTC and diffing.
 */
function tzOffsetMs(date: Date, tz: string): number {
  const p = toLocalParts(date, tz);
  const asUtc = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
  return asUtc - date.getTime();
}

/**
 * Convert a local wall-clock time in `tz` to a DST-correct UTC Date. Uses two
 * offset probes to resolve the discontinuity around DST transitions. For
 * nonexistent times (spring-forward gap) the result lands just after the gap;
 * for ambiguous times (fall-back) it resolves consistently.
 */
export function localDateTimeToUtc(wc: LocalWallClock, tz: string): Date {
  const naiveUtc = Date.UTC(wc.y, wc.mo - 1, wc.d, wc.h, wc.mi, 0);
  // First guess: subtract the offset at the naive instant.
  const offset1 = tzOffsetMs(new Date(naiveUtc), tz);
  const guess1 = naiveUtc - offset1;
  // Refine using the offset at the guessed instant.
  const offset2 = tzOffsetMs(new Date(guess1), tz);
  const guess2 = naiveUtc - offset2;
  return new Date(guess2);
}

/** 'YYYY-MM-DD' for the local day of `date` in `tz`. */
export function localDayKey(date: Date, tz: string): string {
  const p = toLocalParts(date, tz);
  const mo = String(p.mo).padStart(2, "0");
  const d = String(p.d).padStart(2, "0");
  return `${p.y}-${mo}-${d}`;
}

/** True when the local time of `date` in `tz` is within quiet hours 22:00-07:00. */
export function isInQuietHours(date: Date, tz: string): boolean {
  const { h } = toLocalParts(date, tz);
  return h >= QUIET_START_HOUR || h < QUIET_END_HOUR;
}

/**
 * True when local `date` in `tz` is at or after HH:MM on the same local day.
 * Used for digest/review window checks with 5-minute tick granularity
 * (design section 6: "reached" = due at or before now, today).
 */
export function isMinuteReached(
  date: Date,
  tz: string,
  at: LocalTimeOfDay,
): boolean {
  const { h, mi } = toLocalParts(date, tz);
  return h * 60 + mi >= at.h * 60 + at.mi;
}

/** True when `tz` is a valid IANA timezone id (probes Intl, catches RangeError). */
export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch (err) {
    if (err instanceof RangeError) {
      return false;
    }
    throw err;
  }
}
