import { RRule } from "rrule";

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
