/**
 * Pure plan building and undo inverses (design §4, §5.4, R4.7, R9.1 ordering).
 *
 * A `Plan` is an ordered list of plain-data DB-action descriptors — NOT DB
 * calls. The service layer executes them in order, write-before-confirm (R9.1).
 * Because a plan is plain data it is fully unit-testable here.
 *
 * `computeInverse` derives the single-level undo payload stored in
 * `state.last_action` (design §5.4): done->reopen, delete->restore,
 * create->cancel, snooze->restore-prior-time, rename->restore-prior-title,
 * note-saved->delete-note. Only the most recent action is reversible.
 */

/** A task's reversible fields, captured before a change for undo. */
export interface TaskRemindState {
  remindAtUtc: Date | null;
  snoozedUntilUtc: Date | null;
}

/** DB-action descriptors a plan is built from. */
export type Action =
  | {
      type: "create_task";
      title: string;
      dueAtUtc: Date | null;
      remindAtUtc: Date | null;
      rrule: string | null;
      category: string | null;
    }
  | { type: "complete_task"; taskId: string }
  | {
      type: "snooze_task";
      taskId: string;
      remindAtUtc: Date;
    }
  | {
      type: "reschedule_task";
      taskId: string;
      remindAtUtc: Date;
    }
  | { type: "rename_task"; taskId: string; title: string }
  | { type: "delete_task"; taskId: string }
  | { type: "create_note"; text: string }
  | { type: "delete_note"; text: string }
  | { type: "reopen_task"; taskId: string; remindAtUtc: Date | null }
  | {
      type: "restore_task";
      taskId: string;
      status: string;
      remindAtUtc: Date | null;
      snoozedUntilUtc: Date | null;
    }
  | { type: "cancel_task"; taskId: string }
  | { type: "restore_task_title"; taskId: string; title: string }
  | {
      type: "restore_task_remind";
      taskId: string;
      remindAtUtc: Date | null;
      snoozedUntilUtc: Date | null;
    };

export type Plan = Action[];

/**
 * The undo payload stored in `state.last_action`. It carries the inverse
 * actions plus a human-readable description for the confirmation message
 * (R4.7). `null` means there is no reversible action.
 */
export interface LastAction {
  description: string;
  inverse: Action[];
}

/**
 * Compute the single-level inverse of a just-applied plan. `prior` captures the
 * pre-change state needed to restore (status, title, remind/snooze times), keyed
 * by task id. Returns `null` when the plan contains nothing reversible.
 *
 * Only the primary reversible action of a plan is inverted (single-level undo,
 * design §5.4). For a multi-item capture the inverse cancels every created task.
 */
export interface PriorState {
  /** Prior status per task (for delete->restore). */
  status?: Record<string, string>;
  /** Prior title per task (for rename->restore-title). */
  title?: Record<string, string>;
  /** Prior remind/snooze per task (for snooze/reschedule->restore-time). */
  remind?: Record<string, TaskRemindState>;
}

export function computeInverse(
  plan: Plan,
  prior: PriorState,
): LastAction | null {
  // A capture creates one or more tasks; undo cancels all of them. Service
  // supplies real ids after insert, so inversion is expressed against the ids
  // the service fills in — here we invert by the descriptors present. For the
  // pure tests, create actions carry no id yet, so create->cancel is expressed
  // as a `cancel_task` keyed on the id the service assigns; the service maps it.
  const createCount = plan.filter((a) => a.type === "create_task").length;
  if (createCount > 0) {
    // create -> cancel. The service substitutes the new task ids; the inverse
    // shape is a cancel per created task.
    return {
      description:
        createCount === 1
          ? "the new task was cancelled"
          : `the ${createCount} new tasks were cancelled`,
      inverse: plan
        .filter((a) => a.type === "create_task")
        .map(() => ({ type: "cancel_task", taskId: "" }) as Action),
    };
  }

  // Otherwise invert the single primary command action.
  for (const action of plan) {
    switch (action.type) {
      case "complete_task":
        return {
          description: "the task was reopened",
          inverse: [
            {
              type: "reopen_task",
              taskId: action.taskId,
              remindAtUtc:
                prior.remind?.[action.taskId]?.remindAtUtc ?? null,
            },
          ],
        };
      case "delete_task":
        return {
          description: "the task was restored",
          inverse: [
            {
              type: "restore_task",
              taskId: action.taskId,
              status: prior.status?.[action.taskId] ?? "pending",
              remindAtUtc:
                prior.remind?.[action.taskId]?.remindAtUtc ?? null,
              snoozedUntilUtc:
                prior.remind?.[action.taskId]?.snoozedUntilUtc ?? null,
            },
          ],
        };
      case "snooze_task":
      case "reschedule_task":
        return {
          description:
            action.type === "snooze_task"
              ? "the snooze was undone"
              : "the reschedule was undone",
          inverse: [
            {
              type: "restore_task_remind",
              taskId: action.taskId,
              remindAtUtc:
                prior.remind?.[action.taskId]?.remindAtUtc ?? null,
              snoozedUntilUtc:
                prior.remind?.[action.taskId]?.snoozedUntilUtc ?? null,
            },
          ],
        };
      case "rename_task":
        return {
          description: "the rename was undone",
          inverse: [
            {
              type: "restore_task_title",
              taskId: action.taskId,
              title: prior.title?.[action.taskId] ?? action.title,
            },
          ],
        };
      case "create_note":
        return {
          description: "the note was deleted",
          inverse: [{ type: "delete_note", text: action.text }],
        };
      default:
        break;
    }
  }

  return null;
}

/**
 * Convenience wrapper: `inverseOf(plan, prior)` is `computeInverse`. Kept as a
 * named export because the task brief references both names.
 */
export const inverseOf = computeInverse;

// --- buildPlan ------------------------------------------------------------

import {
  parseDefaultTime,
  resolveWhen,
  type DefaultTime,
  type ResolveResult,
} from "../parse/resolve";
import type { CaptureItem, ParsedMessage } from "../parse/schema";
import { recurrencePhraseToRRule } from "../recurrence";

/** A task already resolved by core/match, needed to build a command plan. */
export interface ResolvedTarget {
  id: string;
}

/**
 * Inputs buildPlan needs beyond the parsed intent: the owner timezone and
 * default reminder time, plus any task the service resolved via core/match for
 * a command. Kept explicit so the function stays pure.
 */
export interface BuildPlanContext {
  tz: string;
  /** DEFAULT_REMINDER_TIME, as "HH:MM" or already parsed. */
  defaultTime: DefaultTime | string;
  /** The task a command targets, once core/match resolved exactly one. */
  target?: ResolvedTarget;
}

/** Outcome of building a plan: either actions to apply, or a clarify. */
export type BuildPlanResult =
  | { kind: "plan"; plan: Plan; clarifications: string[] }
  | { kind: "clarify"; reason: string };

function asDefaultTime(v: DefaultTime | string): DefaultTime {
  return typeof v === "string" ? parseDefaultTime(v) : v;
}

/**
 * Build a plan of DB-action descriptors from a parsed intent (design §4, §5).
 *
 * - `capture`: one `create_task` per item; items whose when resolves to
 *   `clarify` are collected into `clarifications` and still created as undated
 *   pending (never dropped, R2.4/R9.2) — the service asks the owner. Items that
 *   resolve `timed` carry a `remind_at`; `undated` ones carry nulls.
 * - `command`: needs a resolved `target`; builds the matching mutate action.
 *   An `undo` carries no new action (the service replays `state.last_action`).
 * - query/history/question/set_timezone/remember/forget: `remember`/`forget`
 *   map to note actions; the rest produce no DB mutation (empty plan).
 */
export function buildPlan(
  intent: ParsedMessage,
  context: BuildPlanContext,
  now: Date,
): BuildPlanResult {
  const defaultTime = asDefaultTime(context.defaultTime);

  switch (intent.intent) {
    case "capture": {
      const plan: Plan = [];
      const clarifications: string[] = [];
      for (const item of intent.items) {
        const when: ResolveResult = resolveWhen(
          item.datePhrase,
          item.timePhrase,
          now,
          context.tz,
          defaultTime,
        );
        const create = captureToCreate(item, when);
        plan.push(create);
        if (when.kind === "clarify") {
          clarifications.push(`"${item.title}": ${when.reason}`);
        }
      }
      return { kind: "plan", plan, clarifications };
    }

    case "command": {
      if (intent.op === "undo") {
        // Undo replays state.last_action in the service; no new action here.
        return { kind: "plan", plan: [], clarifications: [] };
      }
      if (context.target === undefined) {
        return {
          kind: "clarify",
          reason: "could not identify which task you meant",
        };
      }
      const taskId = context.target.id;
      switch (intent.op) {
        case "done":
          return {
            kind: "plan",
            plan: [{ type: "complete_task", taskId }],
            clarifications: [],
          };
        case "delete":
          return {
            kind: "plan",
            plan: [{ type: "delete_task", taskId }],
            clarifications: [],
          };
        case "rename": {
          const title = intent.params?.title;
          if (title === undefined || title.trim() === "") {
            return { kind: "clarify", reason: "no new title was given" };
          }
          return {
            kind: "plan",
            plan: [{ type: "rename_task", taskId, title }],
            clarifications: [],
          };
        }
        case "snooze":
        case "reschedule": {
          const when = resolveWhen(
            intent.params?.datePhrase ?? intent.params?.intervalPhrase,
            intent.params?.timePhrase,
            now,
            context.tz,
            defaultTime,
          );
          if (when.kind !== "timed") {
            return {
              kind: "clarify",
              reason:
                when.kind === "clarify"
                  ? when.reason
                  : "no new time was given",
            };
          }
          return {
            kind: "plan",
            plan: [
              {
                type:
                  intent.op === "snooze"
                    ? "snooze_task"
                    : "reschedule_task",
                taskId,
                remindAtUtc: when.remindAtUtc,
              },
            ],
            clarifications: [],
          };
        }
        default:
          return { kind: "plan", plan: [], clarifications: [] };
      }
    }

    case "remember":
      return {
        kind: "plan",
        plan: [{ type: "create_note", text: intent.text }],
        clarifications: [],
      };

    case "forget":
      return {
        kind: "plan",
        plan: [{ type: "delete_note", text: intent.text }],
        clarifications: [],
      };

    // Read-only intents produce no DB mutation.
    case "query":
    case "history":
    case "question":
    case "set_timezone":
      return { kind: "plan", plan: [], clarifications: [] };
  }
}

function captureToCreate(item: CaptureItem, when: ResolveResult): Action {
  const category = item.category ?? null;
  if (when.kind === "timed") {
    // A recurrence phrase only yields an RRULE when there is a concrete start
    // instant to anchor it; undated/clarify items stay one-off pending.
    const rrule =
      item.recurrencePhrase !== undefined &&
      item.recurrencePhrase.trim() !== ""
        ? recurrencePhraseToRRule(item.recurrencePhrase, when.remindAtUtc)
        : null;
    return {
      type: "create_task",
      title: item.title,
      dueAtUtc: when.remindAtUtc,
      remindAtUtc: when.remindAtUtc,
      rrule,
      category,
    };
  }
  // undated or clarify -> store as undated pending (never dropped).
  return {
    type: "create_task",
    title: item.title,
    dueAtUtc: null,
    remindAtUtc: null,
    rrule: null,
    category,
  };
}
