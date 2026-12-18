/**
 * Pure nag policy (design §5.3, R3.3). After a reminder with no owner response,
 * follow up at +1h then +3h from the *original* reminder, to a maximum of 3
 * nags total, then stop and mark the task overdue (carried into the next
 * morning digest). Any owner response since the last reminder short-circuits
 * all further nagging.
 *
 * `nagCount` counts nags already sent (0 = only the initial reminder has gone
 * out). No real clock: `now` and the reminder instant are passed in.
 */

/**
 * Offsets (ms) from the original reminder for each nag. The spec (R3.3) names
 * +1h and +3h and caps the total at 3; the third follow-up continues the
 * widening cadence at +5h. After nag #3 the task goes overdue.
 */
const NAG_OFFSETS_MS = [
  60 * 60 * 1000, // nag #1: +1h
  3 * 60 * 60 * 1000, // nag #2: +3h
  5 * 60 * 60 * 1000, // nag #3: +5h
];
const MAX_NAGS = NAG_OFFSETS_MS.length; // 3

export interface NagInput {
  /** When the original reminder for this task was sent. */
  firstReminderAt: Date;
  /** Nags already sent (not counting the initial reminder). */
  nagCount: number;
  /** True if the owner sent any inbound after the last reminder. */
  respondedSinceLastReminder: boolean;
  /** Current instant. */
  now: Date;
}

export type NagDecision =
  | { kind: "wait"; nextNagAt: Date } // a nag is scheduled but not yet due
  | { kind: "nag"; nagNumber: number } // send nag now (1-based)
  | { kind: "stop"; reason: "responded" }
  | { kind: "overdue" }; // cap reached, carry into morning digest

/**
 * Decide what to do about follow-ups for a reminded, still-pending task.
 */
export function nextNag(input: NagInput): NagDecision {
  if (input.respondedSinceLastReminder) {
    return { kind: "stop", reason: "responded" };
  }

  // Cap reached: the third nag has been sent (or more). Transition to overdue.
  if (input.nagCount >= MAX_NAGS) {
    return { kind: "overdue" };
  }

  // The next nag is number nagCount+1, due at its offset from the original
  // reminder. nagCount is 0,1,2 here (3+ already returned overdue above).
  const offset = NAG_OFFSETS_MS[input.nagCount]!;
  const nextNagAt = new Date(input.firstReminderAt.getTime() + offset);

  if (input.now.getTime() >= nextNagAt.getTime()) {
    return { kind: "nag", nagNumber: input.nagCount + 1 };
  }
  return { kind: "wait", nextNagAt };
}
