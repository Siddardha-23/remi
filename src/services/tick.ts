/**
 * Tick service (design §6, R3.1-R3.8, R8.4-R8.5). Runs ONE 5-minute tick with
 * no LLM anywhere (R3.7): select due reminders + due nags, batch them into a
 * single outbound message, hold during quiet hours, gate the morning digest and
 * evening review once per local day, and dispatch idempotently by inserting the
 * `sends` row (UNIQUE `dedupe_key`) BEFORE dispatch. A retried or overlapping
 * tick loses the insert race and skips (R3.8).
 *
 * This is the impure orchestration layer: it wires pure core (nag, schedule,
 * window) to the db and messaging adapters passed in as `deps`. `now` is
 * injected so the whole flow is deterministic in tests.
 */

import type { Database } from "../adapters/db/client";
import {
  insertSend,
  recentMessages,
  selectPendingTasksForTick,
  updateSendChannelMessageId,
  updateTaskFields,
  getStateKey,
} from "../adapters/db/queries";
import type { Message, Task } from "../adapters/db/schema";
import {
  REMINDER_BUTTONS,
  type MessagingChannel,
  type SendResult,
} from "../adapters/messaging";
import type { Logger } from "../lib/logger";
import { localDayKey, toLocalParts } from "../lib/time";
import { nextNag } from "../core/nag";
import { applyQuietHours, isDigestReached, isReviewReached } from "../core/schedule";
import { decide, type SendKind } from "../core/window";
import { readDayCounters, shouldNotifyCapHit, writeDayCounters } from "./caps";

/** Env-derived values the tick needs (no process.env here). */
export interface TickEnv {
  ownerPhone: string;
  userTz: string;
  maxTemplatesPerDay: number;
}

/** Everything the tick needs injected; keeps it testable with no network. */
export interface TickDeps {
  db: Database;
  channel: MessagingChannel;
  logger: Logger;
  env: TickEnv;
}

/** A single task line queued for the batched reminder/nag message. */
interface BatchItem {
  task: Task;
  /** Fresh reminder vs a follow-up nag; drives the dedupe-key segment. */
  kind: "reminder" | "nag";
  /** 1-based nag number when `kind === "nag"`. */
  nagNumber: number;
}

// --- state ----------------------------------------------------------------

async function readTimezone(deps: TickDeps): Promise<string> {
  const tz = await getStateKey(deps.db, "timezone");
  return typeof tz === "string" && tz.length > 0 ? tz : deps.env.userTz;
}

async function readLastInboundAt(deps: TickDeps): Promise<Date | null> {
  const raw = await getStateKey(deps.db, "last_inbound_at");
  if (typeof raw === "string") {
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

// --- selection ------------------------------------------------------------

/**
 * Split the due-task set into fresh reminders and due nags (R3.1-R3.3). A task
 * with no `last_reminded_at` is a fresh reminder. A reminded, still-pending task
 * runs the nag policy: `nag` queues a follow-up; `overdue`/`wait`/`stop` queue
 * nothing (overdue is carried into the morning digest).
 */
function selectBatch(tasks: Task[], responded: Set<string>, now: Date): BatchItem[] {
  const items: BatchItem[] = [];
  for (const task of tasks) {
    if (task.lastRemindedAt === null) {
      items.push({ task, kind: "reminder", nagNumber: 0 });
      continue;
    }
    const decision = nextNag({
      firstReminderAt: task.lastRemindedAt,
      nagCount: task.nagCount,
      respondedSinceLastReminder: responded.has(task.id),
      now,
    });
    if (decision.kind === "nag") {
      items.push({ task, kind: "nag", nagNumber: decision.nagNumber });
    }
  }
  return items;
}

/** Ids of tasks the owner has responded to since their last reminder. */
function respondedTaskIds(tasks: Task[], inbound: Message[]): Set<string> {
  const responded = new Set<string>();
  for (const task of tasks) {
    if (task.lastRemindedAt === null) {
      continue;
    }
    const since = task.lastRemindedAt.getTime();
    const hasReply = inbound.some(
      (m) => m.direction === "in" && m.createdAt.getTime() > since,
    );
    if (hasReply) {
      responded.add(task.id);
    }
  }
  return responded;
}

// --- dedupe keys ----------------------------------------------------------

/**
 * Deterministic dedupe key for the batched reminder/nag message (R3.8). It
 * folds the sorted reminder ids and the sorted `nag:<taskId>:<nagNumber>` pairs
 * into one key under the local day, so an identical re-run skips while a newly
 * due nag (a higher nag number) produces a fresh key.
 */
function batchDedupeKey(items: BatchItem[], dayKey: string): string {
  const reminders = items
    .filter((i) => i.kind === "reminder")
    .map((i) => i.task.id)
    .sort();
  const nags = items
    .filter((i) => i.kind === "nag")
    .map((i) => `${i.task.id}:${i.nagNumber}`)
    .sort();
  return `reminder:[${reminders.join(",")}]:nag:[${nags.join(",")}]:${dayKey}`;
}

// --- message bodies -------------------------------------------------------

function formatLocal(date: Date | null, tz: string): string {
  if (date === null) {
    return "no time";
  }
  const p = toLocalParts(date, tz);
  const h = String(p.h).padStart(2, "0");
  const mi = String(p.mi).padStart(2, "0");
  return `${h}:${mi}`;
}

/** Render the one batched reminder/nag message (R3.2). */
function batchBody(items: BatchItem[], tz: string): string {
  const header =
    items.length === 1 ? "Reminder:" : "Reminders:";
  const lines = items.map((i) => {
    const when = formatLocal(i.task.remindAt ?? i.task.dueAt, tz);
    const tag = i.kind === "nag" ? " (follow-up)" : "";
    return `• ${i.task.title} — ${when}${tag}`;
  });
  return `${header}\n${lines.join("\n")}`;
}

// --- dispatch helper ------------------------------------------------------

/**
 * Idempotent send of one unit (R3.8, R9.1): insert the `sends` row under its
 * UNIQUE dedupe key BEFORE dispatch. On conflict (`skipped`) another tick
 * already sent, so skip. Only on `inserted` choose the channel (core/window)
 * and dispatch; a `skip` decision carries the send forward. Returns whether a
 * template was actually sent (so the caller advances the daily template count).
 */
async function dispatchUnit(
  deps: TickDeps,
  opts: {
    kind: SendKind;
    taskId: string | null;
    dedupeKey: string;
    freeformBody: string;
    templateName: string;
    templateParams: string[];
    templateButtons?: string[];
    now: Date;
    lastInboundAt: Date | null;
    templatesSentToday: number;
  },
): Promise<{ dispatched: boolean; usedTemplate: boolean }> {
  const decision = decide(opts.kind, opts.now, { lastInboundAt: opts.lastInboundAt }, {
    templatesSentToday: opts.templatesSentToday,
    maxTemplatesPerDay: deps.env.maxTemplatesPerDay,
  });
  if (decision === "skip") {
    deps.logger.info("tick.skip_window", { kind: opts.kind, dedupeKey: opts.dedupeKey });
    return { dispatched: false, usedTemplate: false };
  }

  const inserted = await insertSend(deps.db, {
    taskId: opts.taskId,
    kind: opts.kind,
    dedupeKey: opts.dedupeKey,
    via: decision,
  });
  if (inserted.status === "skipped") {
    deps.logger.info("tick.skip_dedupe", { kind: opts.kind, dedupeKey: opts.dedupeKey });
    return { dispatched: false, usedTemplate: false };
  }

  let result: SendResult;
  if (decision === "freeform") {
    result =
      opts.kind === "reminder" || opts.kind === "nag"
        ? await deps.channel.sendButtons(
            deps.env.ownerPhone,
            opts.freeformBody,
            [...REMINDER_BUTTONS],
          )
        : await deps.channel.sendText(deps.env.ownerPhone, opts.freeformBody);
  } else {
    result = await deps.channel.sendTemplate(deps.env.ownerPhone, {
      name: opts.templateName,
      languageCode: "en",
      bodyParams: opts.templateParams,
      ...(opts.templateButtons !== undefined
        ? { buttonPayloads: opts.templateButtons }
        : {}),
    });
  }

  if (result.channelMessageId !== null) {
    await updateSendChannelMessageId(deps.db, inserted.row.id, result.channelMessageId);
  }
  deps.logger.info("tick.send", {
    kind: opts.kind,
    via: decision,
    dedupeKey: opts.dedupeKey,
  });
  return { dispatched: true, usedTemplate: decision === "template" };
}

// --- main entry -----------------------------------------------------------

/**
 * Run one tick end to end. Errors bubble to the caller (the route wraps and
 * logs them, still returning 200 after processing — verification is upstream).
 */
export async function runTick(deps: TickDeps, now: Date): Promise<void> {
  const logger = deps.logger;
  const tz = await readTimezone(deps);
  const dayKey = localDayKey(now, tz);
  logger.info("tick.start", { tz, dayKey });

  const lastInboundAt = await readLastInboundAt(deps);
  let counters = await readDayCounters(deps.db, dayKey);

  // 1. Selection + batching (R3.1/R3.2): due reminders + due nags → ONE message.
  const due = await selectPendingTasksForTick(deps.db, now);
  const inbound = await recentMessages(deps.db, now);
  const responded = respondedTaskIds(due, inbound);
  const items = selectBatch(due, responded, now);
  logger.info("tick.batch", {
    due: due.length,
    reminders: items.filter((i) => i.kind === "reminder").length,
    nags: items.filter((i) => i.kind === "nag").length,
  });

  // 2. Quiet-hours hold (R3.4): if local now is within 22:00-07:00, do not
  //    dispatch now — the next tick at/after 07:00 sends. Selection still ran.
  const held = applyQuietHours(now, tz).getTime() !== now.getTime();

  if (!held && items.length > 0) {
    const dedupeKey = batchDedupeKey(items, dayKey);
    const body = batchBody(items, tz);
    // One unit covers the whole batch; it carries at least one reminder when
    // present, else it is all nags. Templates use the first item as the sample.
    const kind: SendKind = items.some((i) => i.kind === "reminder")
      ? "reminder"
      : "nag";
    const sample = items[0]!.task;
    const outcome = await dispatchUnit(deps, {
      kind,
      taskId: items.length === 1 ? sample.id : null,
      dedupeKey,
      freeformBody: body,
      templateName: "task_reminder",
      templateParams: [sample.title, formatLocal(sample.remindAt ?? sample.dueAt, tz)],
      templateButtons: ["done", "snooze_1h"],
      now,
      lastInboundAt,
      templatesSentToday: counters.templatesSent,
    });
    if (outcome.dispatched) {
      // Advance nag bookkeeping only for actually-dispatched items (R3.3).
      for (const item of items) {
        const nagCount =
          item.kind === "nag" ? item.nagNumber : item.task.nagCount;
        await updateTaskFields(deps.db, item.task.id, {
          nagCount,
          lastRemindedAt: now,
        });
      }
      counters = await applyTemplateSend(deps, dayKey, counters, outcome.usedTemplate);
    }
  } else if (held && items.length > 0) {
    logger.info("tick.hold_quiet_hours", { items: items.length });
  }

  // 3. Digest/review gates (R3.5/R3.6): once per local day via the sends key.
  if (!held && isDigestReached(now, tz)) {
    const outcome = await dispatchUnit(deps, {
      kind: "digest",
      taskId: null,
      dedupeKey: `digest:${dayKey}`,
      freeformBody: buildDigestBody(due, now, tz),
      templateName: "daily_digest",
      templateParams: [buildDigestBody(due, now, tz)],
      now,
      lastInboundAt,
      templatesSentToday: counters.templatesSent,
    });
    if (outcome.dispatched) {
      counters = await applyTemplateSend(deps, dayKey, counters, outcome.usedTemplate);
    }
  }
  if (!held && isReviewReached(now, tz)) {
    const outcome = await dispatchUnit(deps, {
      kind: "review",
      taskId: null,
      dedupeKey: `review:${dayKey}`,
      freeformBody: buildReviewBody(due, now, tz),
      templateName: "daily_digest",
      templateParams: [buildReviewBody(due, now, tz)],
      now,
      lastInboundAt,
      templatesSentToday: counters.templatesSent,
    });
    if (outcome.dispatched) {
      counters = await applyTemplateSend(deps, dayKey, counters, outcome.usedTemplate);
    }
  }
}

/**
 * After a template send, increment today's template count and, when the cap is
 * reached for the first time this day, notify the owner once and degrade
 * (R6.2/R8.4). Free-form sends do not count toward the template cap.
 */
async function applyTemplateSend(
  deps: TickDeps,
  dayKey: string,
  counters: { llmCalls: number; templatesSent: number; capsNotified: boolean },
  usedTemplate: boolean,
): Promise<typeof counters> {
  if (!usedTemplate) {
    return counters;
  }
  counters.templatesSent += 1;
  await writeDayCounters(deps.db, dayKey, counters);
  if (counters.templatesSent >= deps.env.maxTemplatesPerDay) {
    const first = await shouldNotifyCapHit(deps.db, dayKey);
    if (first) {
      deps.logger.warn("tick.cap_hit", { dayKey, templatesSent: counters.templatesSent });
      await deps.channel.sendText(
        deps.env.ownerPhone,
        "I've hit my daily template limit, so some reminders may be delayed until the window reopens.",
      );
      counters.capsNotified = true;
    }
  }
  return counters;
}

// --- digest / review bodies -----------------------------------------------

/** Morning digest body (R3.5): today's items, overdue, and the pending count. */
function buildDigestBody(due: Task[], now: Date, tz: string): string {
  const todayKey = localDayKey(now, tz);
  const today = due.filter(
    (t) => t.dueAt !== null && localDayKey(t.dueAt, tz) === todayKey,
  );
  const overdue = due.filter(
    (t) => t.dueAt !== null && t.dueAt.getTime() < now.getTime(),
  );
  const undated = due.filter((t) => t.dueAt === null).length;
  const lines: string[] = ["Good morning. Here's your day:"];
  if (today.length > 0) {
    lines.push("Today:");
    for (const t of today) {
      lines.push(`• ${t.title} — ${formatLocal(t.remindAt ?? t.dueAt, tz)}`);
    }
  }
  if (overdue.length > 0) {
    lines.push("Overdue:");
    for (const t of overdue) {
      lines.push(`• ${t.title}`);
    }
  }
  lines.push(`${undated} undated pending.`);
  return lines.join("\n");
}

/** Evening review body (R3.6): still-open-today and due-tomorrow. */
function buildReviewBody(due: Task[], now: Date, tz: string): string {
  const todayKey = localDayKey(now, tz);
  const tomorrowKey = localDayKey(new Date(now.getTime() + 86_400_000), tz);
  const openToday = due.filter(
    (t) => t.dueAt !== null && localDayKey(t.dueAt, tz) === todayKey,
  );
  const tomorrow = due.filter(
    (t) => t.dueAt !== null && localDayKey(t.dueAt, tz) === tomorrowKey,
  );
  const lines: string[] = ["Evening review."];
  if (openToday.length > 0) {
    lines.push("Still open today:");
    for (const t of openToday) {
      lines.push(`• ${t.title}`);
    }
  }
  if (tomorrow.length > 0) {
    lines.push("Due tomorrow:");
    for (const t of tomorrow) {
      lines.push(`• ${t.title} — ${formatLocal(t.remindAt ?? t.dueAt, tz)}`);
    }
  }
  return lines.join("\n");
}
