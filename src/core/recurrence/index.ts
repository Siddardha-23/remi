import { RRule, Weekday } from "rrule";

/**
 * Pure recurrence helper (design §5.5, R4.8). Given an RRULE string and the
 * last due instant, compute the next occurrence strictly after it.
 *
 * The `rrule` package works in UTC-naive `Date`s, so we keep everything in UTC
 * (tasks store UTC timestamps). `after(lastDue, false)` excludes `lastDue`
 * itself. Returns `null` when the rule has no further occurrence.
 */
export function nextOccurrence(
  rruleString: string,
  lastDueUtc: Date,
): Date | null {
  const rule = RRule.fromString(rruleString);
  const next = rule.after(lastDueUtc, false);
  return next;
}

/** Weekday names (0=Monday … 6=Sunday, matching rrule's `Weekday` constants). */
const WEEKDAY_RRULE: Record<string, Weekday> = {
  monday: RRule.MO,
  tuesday: RRule.TU,
  wednesday: RRule.WE,
  thursday: RRule.TH,
  friday: RRule.FR,
  saturday: RRule.SA,
  sunday: RRule.SU,
};

/**
 * Pure recurrence-phrase -> RRULE string conversion (design §5.5, R4.8). Maps a
 * small phrase grammar to an RRULE anchored at `dtstartUtc`:
 *
 *  - "every day" / "daily"            -> FREQ=DAILY
 *  - "every week" / "weekly"          -> FREQ=WEEKLY
 *  - "every <weekday>"                -> FREQ=WEEKLY;BYDAY=<day>
 *  - "every month" / "monthly"        -> FREQ=MONTHLY
 *  - "every year" / "yearly" / "annually" -> FREQ=YEARLY
 *
 * Returns `null` for anything outside the grammar so the caller stores an
 * ordinary one-off task rather than guessing.
 */
export function recurrencePhraseToRRule(
  phrase: string,
  dtstartUtc: Date,
): string | null {
  const p = phrase.trim().toLowerCase();

  let freq: number | null = null;
  let byweekday: Weekday | undefined;

  if (p === "every day" || p === "daily") {
    freq = RRule.DAILY;
  } else if (p === "every week" || p === "weekly") {
    freq = RRule.WEEKLY;
  } else if (p === "every month" || p === "monthly") {
    freq = RRule.MONTHLY;
  } else if (p === "every year" || p === "yearly" || p === "annually") {
    freq = RRule.YEARLY;
  } else {
    const wd = /^every\s+([a-z]+)$/.exec(p);
    if (wd !== null && wd[1] !== undefined && wd[1] in WEEKDAY_RRULE) {
      freq = RRule.WEEKLY;
      byweekday = WEEKDAY_RRULE[wd[1]];
    }
  }

  if (freq === null) {
    return null;
  }

  const options: { freq: number; dtstart: Date; byweekday?: Weekday } = {
    freq,
    dtstart: dtstartUtc,
  };
  if (byweekday !== undefined) {
    options.byweekday = byweekday;
  }
  return new RRule(options).toString();
}
