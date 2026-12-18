import { localDateTimeToUtc, toLocalParts } from "../../lib/time";

/**
 * Pure phrase -> UTC resolution (design §5.1, R2.2-R2.4, R2.6). Takes the raw
 * date/time phrases the LLM extracted plus `now`, the owner's IANA `tz`, and
 * the default reminder time, and returns one of:
 *
 *  - `{kind:'timed', remindAtUtc}` — a concrete UTC instant to remind at.
 *  - `{kind:'undated'}` — no date phrase; store as an undated pending task.
 *  - `{kind:'clarify', reason}` — ambiguous/vague/past; ask one question and
 *    never guess (R2.6).
 *
 * No network, DB, or real clock: `now` is supplied. The phrase grammar is
 * deliberately small and documented below; anything outside it is `clarify`.
 */

export type ResolveResult =
  | { kind: "timed"; remindAtUtc: Date }
  | { kind: "undated" }
  | { kind: "clarify"; reason: string };

/** Parsed default reminder time, e.g. "09:00" -> {h:9, mi:0}. */
export interface DefaultTime {
  h: number;
  mi: number;
}

/** Parse a "HH:MM" default-time string; throws on a malformed value. */
export function parseDefaultTime(value: string): DefaultTime {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (m === null) {
    throw new Error(`Invalid DEFAULT_REMINDER_TIME: ${value}`);
  }
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) {
    throw new Error(`Invalid DEFAULT_REMINDER_TIME: ${value}`);
  }
  return { h, mi };
}

/** A resolved calendar day (local), with no time-of-day yet. */
interface LocalDate {
  y: number;
  mo: number;
  d: number;
}

/** Phrases that are explicitly too vague to resolve (R2.6). */
const VAGUE_DATE = new Set([
  "sometime",
  "someday",
  "later",
  "soon",
  "eventually",
  "whenever",
]);

/** Phrases that point to the past and must be clarified (R2.6). */
const PAST_DATE = new Set(["yesterday", "last week", "last month"]);

const WEEKDAYS: Record<string, number> = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
};

/** Add `days` to a local calendar date, normalising via UTC day math. */
function addDays(date: LocalDate, days: number): LocalDate {
  const t = Date.UTC(date.y, date.mo - 1, date.d) + days * 86_400_000;
  const dt = new Date(t);
  return {
    y: dt.getUTCFullYear(),
    mo: dt.getUTCMonth() + 1,
    d: dt.getUTCDate(),
  };
}

/** Local weekday (0=Sun) of a local calendar date. */
function weekdayOf(date: LocalDate): number {
  return new Date(Date.UTC(date.y, date.mo - 1, date.d)).getUTCDay();
}

/**
 * Resolve a date phrase to a local calendar day, relative to `today` (the
 * local day of `now`). Returns `null` when the phrase is not in the grammar so
 * the caller can clarify.
 */
function resolveDatePhrase(
  phrase: string,
  today: LocalDate,
): LocalDate | null {
  const p = phrase.trim().toLowerCase();

  if (p === "today" || p === "tonight") {
    return today;
  }
  if (p === "tomorrow") {
    return addDays(today, 1);
  }
  if (p === "day after tomorrow" || p === "the day after tomorrow") {
    return addDays(today, 2);
  }

  // "on the Nth" / "the Nth" / "Nth" -> that day-of-month, this month if still
  // ahead, else next month.
  const dom = /^(?:on\s+)?(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)?$/.exec(p);
  if (dom !== null) {
    const day = Number(dom[1]);
    if (day >= 1 && day <= 31) {
      let target: LocalDate = { y: today.y, mo: today.mo, d: day };
      if (day < today.d) {
        const next =
          today.mo === 12
            ? { y: today.y + 1, mo: 1 }
            : { y: today.y, mo: today.mo + 1 };
        target = { y: next.y, mo: next.mo, d: day };
      }
      return target;
    }
  }

  // Weekday names: "monday" / "next monday" -> the next such weekday ahead.
  const wd = /^(?:next\s+|this\s+)?([a-z]+)$/.exec(p);
  if (wd !== null && wd[1] !== undefined && wd[1] in WEEKDAYS) {
    const target = WEEKDAYS[wd[1]] as number;
    const cur = weekdayOf(today);
    let delta = (target - cur + 7) % 7;
    if (delta === 0) {
      delta = 7; // a bare weekday name means the upcoming one, not today
    }
    return addDays(today, delta);
  }

  // ISO date "YYYY-MM-DD".
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(p);
  if (iso !== null) {
    return { y: Number(iso[1]), mo: Number(iso[2]), d: Number(iso[3]) };
  }

  return null;
}

/**
 * Resolve a time phrase to a local time-of-day. Returns `null` when the phrase
 * is not in the grammar so the caller can clarify.
 */
function resolveTimePhrase(phrase: string): DefaultTime | null {
  const p = phrase.trim().toLowerCase();

  if (p === "noon" || p === "midday") {
    return { h: 12, mi: 0 };
  }
  if (p === "midnight") {
    return { h: 0, mi: 0 };
  }

  // "6pm", "6:30pm", "18:00", "6 pm".
  const m = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/.exec(p);
  if (m !== null) {
    let h = Number(m[1]);
    const mi = m[2] !== undefined ? Number(m[2]) : 0;
    const ap = m[3];
    if (mi > 59) {
      return null;
    }
    if (ap === "am") {
      if (h < 1 || h > 12) {
        return null;
      }
      if (h === 12) {
        h = 0;
      }
    } else if (ap === "pm") {
      if (h < 1 || h > 12) {
        return null;
      }
      if (h !== 12) {
        h += 12;
      }
    } else if (h > 23) {
      return null;
    }
    return { h, mi };
  }

  return null;
}

/**
 * Parse a bare duration phrase to milliseconds (R4.3 snooze intervals). The
 * grammar is small and deliberate:
 *
 *  - "<n> min" / "minute" / "minutes"        -> n * 60_000
 *  - "<n> hour" / "hours" / "hr" / "hrs"      -> n * 3_600_000
 *  - "<n> day" / "days"                       -> n * 86_400_000
 *  - "<n> week" / "weeks"                     -> n * 604_800_000
 *
 * "an hour"/"a day" are treated as 1. Returns `null` for anything outside the
 * grammar (dates, times, vague phrases), so the caller can fall back or
 * clarify. Pure: no clock, no I/O.
 */
export function parseInterval(phrase: string): number | null {
  const p = phrase.trim().toLowerCase();
  const m = /^(?:(\d+)|an?)\s*(min|mins|minute|minutes|hour|hours|hr|hrs|day|days|week|weeks)$/.exec(
    p,
  );
  if (m === null) {
    return null;
  }
  const n = m[1] === undefined ? 1 : Number(m[1]);
  const unit = m[2] as string;
  let unitMs: number;
  if (unit.startsWith("min")) {
    unitMs = 60_000;
  } else if (unit === "hour" || unit === "hours" || unit === "hr" || unit === "hrs") {
    unitMs = 3_600_000;
  } else if (unit === "day" || unit === "days") {
    unitMs = 86_400_000;
  } else {
    unitMs = 604_800_000;
  }
  return n * unitMs;
}

/**
 * Resolve a capture item's date/time phrases to a reminder instant.
 *
 * Rules (R2.2-R2.4, R2.6):
 *  - No date phrase -> `undated`.
 *  - Vague date ('sometime') or past date ('yesterday') -> `clarify`.
 *  - Unparseable date or time phrase -> `clarify` (never guess).
 *  - Date but no time -> use `defaultTime` (default 09:00).
 *  - Resolved instant in the past relative to `now` -> `clarify`.
 */
export function resolveWhen(
  datePhrase: string | undefined,
  timePhrase: string | undefined,
  now: Date,
  tz: string,
  defaultTime: DefaultTime,
): ResolveResult {
  if (datePhrase === undefined || datePhrase.trim() === "") {
    return { kind: "undated" };
  }

  const dp = datePhrase.trim().toLowerCase();
  if (VAGUE_DATE.has(dp)) {
    return { kind: "clarify", reason: `"${datePhrase}" is too vague to schedule` };
  }
  if (PAST_DATE.has(dp)) {
    return {
      kind: "clarify",
      reason: `"${datePhrase}" refers to the past`,
    };
  }

  const nowParts = toLocalParts(now, tz);
  const today: LocalDate = { y: nowParts.y, mo: nowParts.mo, d: nowParts.d };

  const date = resolveDatePhrase(datePhrase, today);
  if (date === null) {
    return {
      kind: "clarify",
      reason: `could not understand the date "${datePhrase}"`,
    };
  }

  let time: DefaultTime | null = defaultTime;
  if (timePhrase !== undefined && timePhrase.trim() !== "") {
    time = resolveTimePhrase(timePhrase);
    if (time === null) {
      return {
        kind: "clarify",
        reason: `could not understand the time "${timePhrase}"`,
      };
    }
  }

  const remindAtUtc = localDateTimeToUtc(
    { y: date.y, mo: date.mo, d: date.d, h: time.h, mi: time.mi },
    tz,
  );

  if (remindAtUtc.getTime() <= now.getTime()) {
    return {
      kind: "clarify",
      reason: "that time is in the past",
    };
  }

  return { kind: "timed", remindAtUtc };
}
