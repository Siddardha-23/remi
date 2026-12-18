/**
 * Pure free-form vs template decision (design §7, R8.1, R8.2, R8.4, R8.5).
 *
 * The 24h messaging window is open when the owner messaged within the last 24
 * hours. While open, everything goes free-form (preferred, R8.5). While closed,
 * only kinds that have an approved utility template may go out, and only until
 * the daily template cap is hit; everything else is skipped and carried forward.
 *
 * No real clock: `now`, the last-inbound instant, and today's counters are
 * passed in.
 */

const WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Send kinds the tick/service may need to dispatch. Only `reminder` and
 * `digest` have approved utility templates (design §7.1); `review` reuses the
 * digest template shape. Reactions to an inbound (confirm/answer/query/clarify)
 * always happen with the window open, so they are free-form by definition.
 */
export type SendKind =
  | "reminder"
  | "nag"
  | "digest"
  | "review"
  | "confirm"
  | "answer"
  | "query"
  | "clarify"
  | "system";

/** Kinds that have an approved utility template to fall back on when closed. */
const TEMPLATE_KINDS = new Set<SendKind>(["reminder", "nag", "digest", "review"]);

export interface WindowState {
  /** When the owner last sent an accepted inbound message, or null if never. */
  lastInboundAt: Date | null;
}

export interface CountersToday {
  /** Templates already sent today (local day). */
  templatesSentToday: number;
  /** The configured cap (MAX_TEMPLATES_PER_DAY). */
  maxTemplatesPerDay: number;
}

export type WindowDecision = "freeform" | "template" | "skip";

/** True when the messaging window is open at `now`. */
export function isWindowOpen(now: Date, state: WindowState): boolean {
  if (state.lastInboundAt === null) {
    return false;
  }
  return now.getTime() - state.lastInboundAt.getTime() < WINDOW_MS;
}

/**
 * Decide how (or whether) to send a message of `kind` now.
 *
 *  - window open                                   -> `freeform`
 *  - closed, kind has a template, under cap        -> `template`
 *  - closed, kind has a template, at/over cap      -> `skip` (carry forward)
 *  - closed, kind has no template                  -> `skip`
 */
export function decide(
  kind: SendKind,
  now: Date,
  state: WindowState,
  countersToday: CountersToday,
): WindowDecision {
  if (isWindowOpen(now, state)) {
    return "freeform";
  }
  if (!TEMPLATE_KINDS.has(kind)) {
    return "skip";
  }
  if (countersToday.templatesSentToday >= countersToday.maxTemplatesPerDay) {
    return "skip";
  }
  return "template";
}
