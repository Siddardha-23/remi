import {
  isMinuteReached,
  localDateTimeToUtc,
  toLocalParts,
  type LocalTimeOfDay,
} from "../../lib/time";
import type { DefaultTime } from "../parse/resolve";

/**
 * Pure scheduling helpers (design §5.2, R3.1, R3.4-R3.6). Time and timezone
 * are passed in; no real clock. Everything stored/returned is UTC.
 */

const QUIET_END: LocalTimeOfDay = { h: 7, mi: 0 }; // 07:00 local
const DIGEST_AT: LocalTimeOfDay = { h: 7, mi: 30 }; // 07:30 local
const REVIEW_AT: LocalTimeOfDay = { h: 20, mi: 30 }; // 20:30 local

/**
 * Compute a task's reminder instant. When `dueUtc` is known, that is the
 * reminder time. When only a due *date* is known (no time), the reminder is
 * the default time on that local day. Returns `null` when there is no date at
 * all (undated task — no timed reminder).
 */
export function computeRemindAt(
  dueUtc: Date | null,
  _now: Date,
  tz: string,
  defaultTime: DefaultTime,
): Date | null {
  if (dueUtc === null) {
    return null;
  }
  const local = toLocalParts(dueUtc, tz);
  // A midnight-local due instant means "that day, no specific time" -> default.
  if (local.h === 0 && local.mi === 0 && local.s === 0) {
    return localDateTimeToUtc(
      {
        y: local.y,
        mo: local.mo,
        d: local.d,
        h: defaultTime.h,
        mi: defaultTime.mi,
      },
      tz,
    );
  }
  return dueUtc;
}

/**
 * Hold quiet-hours sends (design §1, R3.4): if the local time of `sendAtUtc`
 * falls in 22:00-07:00, shift it to 07:00 local. A 22:00-23:59 send moves to
 * 07:00 the next local day; a 00:00-06:59 send moves to 07:00 the same local
 * day. Returns `sendAtUtc` unchanged when already outside quiet hours.
 */
export function applyQuietHours(sendAtUtc: Date, tz: string): Date {
  const p = toLocalParts(sendAtUtc, tz);
  const inLateNight = p.h >= 22;
  const inEarlyMorning = p.h < 7;
  if (!inLateNight && !inEarlyMorning) {
    return sendAtUtc;
  }
  // Target local day: next day for the late-night band, same day otherwise.
  let day = { y: p.y, mo: p.mo, d: p.d };
  if (inLateNight) {
    const t =
      Date.UTC(day.y, day.mo - 1, day.d) + 86_400_000;
    const dt = new Date(t);
    day = {
      y: dt.getUTCFullYear(),
      mo: dt.getUTCMonth() + 1,
      d: dt.getUTCDate(),
    };
  }
  return localDateTimeToUtc(
    { y: day.y, mo: day.mo, d: day.d, h: QUIET_END.h, mi: QUIET_END.mi },
    tz,
  );
}

/**
 * Morning-digest window check (R3.5): true when local `now` is at or after
 * 07:30 on its local day. Tick granularity is 5 min; §6 send-dedupe prevents
 * repeats, so "reached" is at-or-after, not a strict equality.
 */
export function isDigestReached(now: Date, tz: string): boolean {
  return isMinuteReached(now, tz, DIGEST_AT);
}

/** Evening-review window check (R3.6): at or after 20:30 local. */
export function isReviewReached(now: Date, tz: string): boolean {
  return isMinuteReached(now, tz, REVIEW_AT);
}
