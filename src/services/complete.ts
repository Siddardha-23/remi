/**
 * Shared "complete a task" helper (design §5.5, R4.8). Marking a task done is
 * used by both the inbound service (the owner says "done") and the tick service
 * (FEAT-003, a Done button handled out of band). Keeping it here means the
 * recurrence-on-completion rule lives in exactly one place.
 *
 * Impure (touches the db adapter) but self-contained: it sets the task done,
 * and when the task carries an RRULE it computes the next occurrence and
 * creates a fresh pending task for it. The completed row stays done for
 * history.
 */

import type { Database } from "../adapters/db/client";
import { createTask, updateTaskStatus } from "../adapters/db/queries";
import type { Task } from "../adapters/db/schema";
import { nextOccurrence } from "../core/recurrence";

export interface CompleteResult {
  /** The id of the task that was marked done. */
  completedTaskId: string;
  /** The next occurrence instant (UTC) when one was scheduled, else null. */
  nextOccurrenceAt: Date | null;
  /** The id of the newly-created recurring occurrence, when one was created. */
  nextTaskId: string | null;
}

/**
 * Mark `task` done (status `done`, `completed_at = now`). When the task recurs
 * (`rrule` set) and the rule has a further occurrence after its last due
 * instant, create a new pending task for that occurrence (same title, category,
 * and rule) and return its id.
 */
export async function completeTask(
  db: Database,
  task: Task,
  now: Date,
): Promise<CompleteResult> {
  await updateTaskStatus(db, task.id, "done", now);

  const result: CompleteResult = {
    completedTaskId: task.id,
    nextOccurrenceAt: null,
    nextTaskId: null,
  };

  if (task.rrule === null) {
    return result;
  }

  const anchor = task.dueAt ?? now;
  const next = nextOccurrence(task.rrule, anchor);
  if (next === null) {
    return result;
  }

  const created = await createTask(db, {
    title: task.title,
    category: task.category,
    status: "pending",
    dueAt: next,
    remindAt: next,
    rrule: task.rrule,
  });
  result.nextOccurrenceAt = next;
  result.nextTaskId = created.id;
  return result;
}
