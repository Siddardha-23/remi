/**
 * Inbound message service (design §4, §5). Handles ONE owner message end to
 * end: dedupe, context assembly, the capped retry-once LLM call with a
 * never-drop raw fallback, plan building, write-before-confirm application,
 * single-level undo state, channel choice, the confirmation send, and
 * structured logs.
 *
 * This is the impure orchestration layer: it wires the pure core
 * (parse/resolve, plan, match, context, window) to the adapters (db, llm,
 * messaging) passed in as `deps`. Core stays pure; `now` is injected.
 */

import type { Database } from "../adapters/db/client";
import {
  createNote,
  createTask,
  fullTextSearch,
  getStateKey,
  getTask,
  insertMessageWithDedupe,
  openTaskSnapshot,
  recentMessages,
  recentNotes,
  updateTaskFields,
  updateTaskStatus,
  upsertStateKey,
} from "../adapters/db/queries";
import type { Task } from "../adapters/db/schema";
import type { LlmAdapter } from "../adapters/llm";
import type { InboundMessage, MessagingChannel } from "../adapters/messaging";
import type { Logger } from "../lib/logger";
import { z } from "zod";
import { localDateTimeToUtc, localDayKey, toLocalParts } from "../lib/time";
import { assembleContext, type ContextSnapshot } from "../core/context";
import { matchTask, type OpenTask } from "../core/match";
import {
  buildPlan,
  computeInverse,
  type Action,
  type LastAction,
  type Plan,
  type PriorState,
} from "../core/plan";
import { parseInterval, resolveWhen } from "../core/parse/resolve";
import {
  parsedMessageSchema,
  type ParsedMessage,
} from "../core/parse/schema";
import { completeTask } from "./complete";
import { shouldNotifyCapHit, type DayCounters } from "./caps";

/** Env-derived values the service needs (no process.env here). */
export interface InboundEnv {
  ownerPhone: string;
  userTz: string;
  defaultReminderTime: string;
  dailyLlmCallCap: number;
  maxTemplatesPerDay: number;
}

/** Everything the service needs injected; keeps it testable with no network. */
export interface InboundDeps {
  db: Database;
  llm: LlmAdapter;
  channel: MessagingChannel;
  logger: Logger;
  env: InboundEnv;
}



/**
 * JSON Schema handed to the model as its `responseSchema`, derived once from the
 * Zod discriminated union (zod v4 ships the converter). `unrepresentable:"any"`
 * keeps the conversion from throwing on constructs Gemini's subset doesn't model.
 */
const PARSED_RESPONSE_SCHEMA = z.toJSONSchema(parsedMessageSchema, {
  unrepresentable: "any",
}) as Record<string, unknown>;

// --- state helpers --------------------------------------------------------

async function readTimezone(deps: InboundDeps): Promise<string> {
  const tz = await getStateKey(deps.db, "timezone");
  return typeof tz === "string" && tz.length > 0 ? tz : deps.env.userTz;
}

async function readCounters(
  deps: InboundDeps,
  dayKey: string,
): Promise<DayCounters> {
  const raw = await getStateKey(deps.db, `counters:${dayKey}`);
  if (raw !== null && typeof raw === "object") {
    const r = raw as Record<string, unknown>;
    return {
      llmCalls: typeof r.llmCalls === "number" ? r.llmCalls : 0,
      templatesSent: typeof r.templatesSent === "number" ? r.templatesSent : 0,
      capsNotified: r.capsNotified === true,
    };
  }
  return { llmCalls: 0, templatesSent: 0, capsNotified: false };
}

async function writeCounters(
  deps: InboundDeps,
  dayKey: string,
  counters: DayCounters,
): Promise<void> {
  await upsertStateKey(deps.db, `counters:${dayKey}`, counters);
}

// --- outbound helper ------------------------------------------------------

/**
 * Send a free-form text reply and record it as an outbound message. The logical
 * `now` (not the DB clock) stamps `created_at` so the recent-chat window and
 * the nag responded-check are deterministic under an injected clock (per the
 * testing convention in structure.md). In production `now` is wall-clock, so
 * this matches the previous DB default to the millisecond.
 */
async function reply(
  deps: InboundDeps,
  to: string,
  body: string,
  now: Date,
  replyToMessageId?: string,
): Promise<void> {
  const opts = replyToMessageId !== undefined ? { replyToMessageId } : undefined;
  const result = await deps.channel.sendText(to, body, opts);
  await insertMessageWithDedupe(deps.db, {
    // Outbound ids are not from Meta's inbound space; prefix to stay unique and
    // avoid colliding with (deduped) inbound wa_message_ids.
    waMessageId: result.channelMessageId ?? `out:${Date.now()}:${Math.random()}`,
    direction: "out",
    body,
    createdAt: now,
  });
  deps.logger.info("send.dispatched", {
    channelMessageId: result.channelMessageId,
    kind: "freeform",
  });
}

// --- main entry -----------------------------------------------------------

/**
 * Handle one inbound owner message (design §4). Errors bubble to the caller
 * (the route wraps and logs them without surfacing to Meta).
 */
export async function handleInbound(
  deps: InboundDeps,
  inbound: InboundMessage,
  now: Date,
): Promise<void> {
  const logger = deps.logger;
  const to = deps.env.ownerPhone;

  // 1. Dedupe-insert the inbound message (R1.5). Stamp created_at with the
  //    logical `now` so the nag responded-check and recent-chat window are
  //    deterministic under an injected clock (matches wall-clock in prod).
  const inserted = await insertMessageWithDedupe(deps.db, {
    waMessageId: inbound.waMessageId,
    direction: "in",
    body: inbound.text ?? inbound.buttonPayload ?? "",
    createdAt: now,
  });
  if (inserted.status === "skipped") {
    logger.info("inbound.duplicate", { waMessageId: inbound.waMessageId });
    return;
  }
  logger.info("inbound.received", {
    waMessageId: inbound.waMessageId,
    kind: inbound.kind,
  });

  // 2. The window reopens on every accepted inbound (R8.3).
  await upsertStateKey(deps.db, "last_inbound_at", now.toISOString());

  const tz = await readTimezone(deps);
  const dayKey = localDayKey(now, tz);

  // 3. Load the open-task snapshot once; several paths reuse it.
  const openTasks = await openTaskSnapshot(deps.db);

  // 4. A tapped quick-reply button is a command, no LLM needed.
  if (inbound.kind === "button" && inbound.buttonPayload !== undefined) {
    await handleButton(deps, inbound, openTasks, now, tz, to);
    return;
  }

  const text = inbound.text ?? "";

  // 5. LLM daily cap (R6.2): notify once, then skip the model.
  const counters = await readCounters(deps, dayKey);
  if (counters.llmCalls >= deps.env.dailyLlmCallCap) {
    logger.warn("inbound.cap_hit", { dayKey, llmCalls: counters.llmCalls });
    if (await shouldNotifyCapHit(deps.db, dayKey)) {
      await reply(
        deps,
        to,
        "I've hit my daily limit for understanding new messages. Reminders still run; try again tomorrow.",
        now,
        inbound.waMessageId,
      );
    }
    return;
  }

  // 6. Assemble context (R7.1-R7.3) for the prompt.
  const snapshot = await buildSnapshot(deps, inbound, openTasks, now);
  const context = assembleContext(snapshot, now, tz);

  // 7. Capped LLM call with retry-once then never-drop raw fallback (R9.2).
  const prompt = buildPrompt(context, text);
  const parsed = await parseWithRetry(deps, prompt, dayKey, counters);
  if (parsed === null) {
    // Both attempts failed: save the raw text as an undated pending task.
    await createTask(deps.db, {
      title: text.length > 0 ? text : "(unparsed message)",
      status: "pending",
    });
    logger.warn("inbound.llm_result", { valid: false, savedRaw: true });
    await reply(
      deps,
      to,
      "I couldn't make sense of that, so I saved it as an undated task for you to sort later.",
      now,
      inbound.waMessageId,
    );
    return;
  }
  logger.info("inbound.llm_result", { intent: parsed.intent, valid: true });

  // 8. Dispatch on intent.
  await applyParsed(deps, parsed, inbound, openTasks, now, tz, dayKey, to);
}

// --- LLM call -------------------------------------------------------------

/**
 * Call the model, incrementing the daily counter per real call, and Zod-parse
 * the result. On any failure retry exactly once; return `null` when the second
 * attempt also fails (caller does the raw fallback).
 */
async function parseWithRetry(
  deps: InboundDeps,
  prompt: string,
  dayKey: string,
  counters: DayCounters,
): Promise<ParsedMessage | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    counters.llmCalls += 1;
    await writeCounters(deps, dayKey, counters);
    try {
      const raw = await deps.llm.generateJson(prompt, PARSED_RESPONSE_SCHEMA);
      const result = parsedMessageSchema.safeParse(JSON.parse(raw));
      if (result.success) {
        return result.data;
      }
    } catch {
      // fall through to retry / fallback
    }
  }
  return null;
}

// --- context --------------------------------------------------------------

async function buildSnapshot(
  deps: InboundDeps,
  inbound: InboundMessage,
  openTasks: Task[],
  now: Date,
): Promise<ContextSnapshot> {
  const notes = await recentNotes(deps.db);
  const chat = await recentMessages(deps.db, now);
  const snapshot: ContextSnapshot = {
    openTasks: openTasks.map((t) => ({
      id: t.id,
      title: t.title,
      dueAt: t.dueAt,
      status: t.status,
    })),
    notes: notes.map((n) => ({ id: n.id, text: n.text })),
    recentChat: chat.map((m) => ({
      id: m.id,
      direction: m.direction === "out" ? "out" : "in",
      body: m.body ?? "",
      createdAt: m.createdAt,
    })),
  };
  // Reply quote (R7.3): include the quoted message's related task when present.
  if (inbound.replyToMessageId !== undefined) {
    const quoted = openTasks.find((t) => t.id === inbound.replyToMessageId);
    if (quoted !== undefined) {
      snapshot.replyQuote = {
        message: {
          id: inbound.replyToMessageId,
          direction: "out",
          body: quoted.title,
          createdAt: now,
        },
        task: {
          id: quoted.id,
          title: quoted.title,
          dueAt: quoted.dueAt,
          status: quoted.status,
        },
      };
    }
  }
  return snapshot;
}

/** Build the single prompt string handed to the model. */
function buildPrompt(
  context: ReturnType<typeof assembleContext>,
  messageText: string,
): string {
  const parts: string[] = [];
  parts.push(
    "You extract fields from a personal reminder assistant message. Return ONLY JSON matching the schema. Do not resolve dates to timestamps and do not invent task ids.",
  );
  parts.push(
    `Now: ${context.header.weekday} ${context.header.localDate} ${context.header.localTime} (${context.header.timezone}).`,
  );
  if (context.openTasks.length > 0) {
    parts.push("Open tasks:");
    for (const t of context.openTasks) {
      const due = t.dueAt === null ? "no date" : t.dueAt.toISOString();
      parts.push(`- [${t.id}] ${t.title} (due ${due})`);
    }
  }
  if (context.notes.length > 0) {
    parts.push("Notes:");
    for (const n of context.notes) {
      parts.push(`- ${n.text}`);
    }
  }
  if (context.recentChat.length > 0) {
    parts.push("Recent conversation:");
    for (const m of context.recentChat) {
      parts.push(`${m.direction === "in" ? "owner" : "remi"}: ${m.body}`);
    }
  }
  parts.push(`Owner message: ${messageText}`);
  return parts.join("\n");
}

// --- apply a parsed intent ------------------------------------------------

async function applyParsed(
  deps: InboundDeps,
  parsed: ParsedMessage,
  inbound: InboundMessage,
  openTasks: Task[],
  now: Date,
  tz: string,
  dayKey: string,
  to: string,
): Promise<void> {
  switch (parsed.intent) {
    case "capture":
      await applyCaptureOrNote(deps, parsed, now, tz, to, inbound);
      return;
    case "remember":
    case "forget":
      await applyCaptureOrNote(deps, parsed, now, tz, to, inbound);
      return;
    case "command":
      await applyCommand(deps, parsed, inbound, openTasks, now, tz, to);
      return;
    case "query":
      await answerQuery(deps, parsed.bucket, openTasks, now, tz, to, inbound);
      return;
    case "history":
      await answerHistory(deps, parsed.query, to, inbound, now);
      return;
    case "set_timezone":
      await applySetTimezone(deps, parsed.zonePhrase, to, inbound, now);
      return;
    case "question":
      await answerQuestion(deps, parsed.text, dayKey, now, tz, to, inbound);
      return;
  }
}

// --- capture / notes (plan-driven writes with undo) -----------------------

async function applyCaptureOrNote(
  deps: InboundDeps,
  parsed: ParsedMessage,
  now: Date,
  tz: string,
  to: string,
  inbound: InboundMessage,
): Promise<void> {
  const built = buildPlan(
    parsed,
    { tz, defaultTime: deps.env.defaultReminderTime },
    now,
  );
  if (built.kind === "clarify") {
    await reply(deps, to, `Could you clarify — ${built.reason}?`, now, inbound.waMessageId);
    return;
  }

  const outcome = await applyPlan(deps, built.plan, {}, now);
  if (!outcome.ok) {
    await reply(
      deps,
      to,
      "Something went wrong saving that and I did not record it. Please try again.",
      now,
      inbound.waMessageId,
    );
    return;
  }

  // Undo: substitute the real inserted ids into create->cancel placeholders.
  await storeUndo(deps, built.plan, {}, outcome.createdTaskIds);

  const lines = buildCaptureEcho(deps, built.plan, outcome, tz);
  const clarifySuffix =
    built.clarifications.length > 0
      ? `\n(I couldn't schedule: ${built.clarifications.join("; ")})`
      : "";
  await reply(deps, to, lines + clarifySuffix, now, inbound.waMessageId);
}

/** Render the capture/note confirmation echo. */
function buildCaptureEcho(
  deps: InboundDeps,
  plan: Plan,
  outcome: ApplyOutcome,
  tz: string,
): string {
  const lines: string[] = [];
  let created = 0;
  for (const action of plan) {
    if (action.type === "create_task") {
      const when =
        action.remindAtUtc === null
          ? "no date"
          : formatLocal(action.remindAtUtc, tz);
      lines.push(`• ${action.title} — ${when}`);
      created += 1;
    } else if (action.type === "create_note") {
      lines.push(`Noted: ${action.text}`);
    } else if (action.type === "delete_note") {
      lines.push(outcome.noteDeleted ? "Forgotten." : "I had no record of that.");
    }
  }
  if (created > 0) {
    return `Saved:\n${lines.join("\n")}`;
  }
  return lines.join("\n");
}

// --- commands (done/snooze/reschedule/rename/delete/undo) -----------------

async function applyCommand(
  deps: InboundDeps,
  parsed: Extract<ParsedMessage, { intent: "command" }>,
  inbound: InboundMessage,
  openTasks: Task[],
  now: Date,
  tz: string,
  to: string,
): Promise<void> {
  if (parsed.op === "undo") {
    await applyUndo(deps, to, inbound, now);
    return;
  }

  const match = matchTask(
    {
      buttonTaskId: inbound.buttonPayload,
      repliedTaskId: inbound.replyToMessageId,
      text: parsed.reference?.text ?? inbound.text ?? "",
    },
    openTasks as OpenTask[],
  );
  if (match.kind === "none") {
    await reply(
      deps,
      to,
      "I couldn't find a matching task. Which one did you mean?",
      now,
      inbound.waMessageId,
    );
    return;
  }
  if (match.kind === "many") {
    const list = match.candidates
      .map((t, i) => `${i + 1}. ${t.title}`)
      .join("\n");
    await reply(
      deps,
      to,
      `I found a few — which one?\n${list}`,
      now,
      inbound.waMessageId,
    );
    return;
  }

  const target = openTasks.find((t) => t.id === match.task.id)!;

  // done routes through the shared complete helper (recurrence on completion).
  if (parsed.op === "done") {
    const prior = capturePrior([target]);
    let result;
    try {
      result = await completeTask(deps.db, target, now);
    } catch {
      await reply(
        deps,
        to,
        "I couldn't mark that done just now and made no change. Please try again.",
        now,
        inbound.waMessageId,
      );
      return;
    }
    await upsertStateKey(deps.db, "last_action", {
      description: "the task was reopened",
      inverse: [
        {
          type: "reopen_task",
          taskId: target.id,
          remindAtUtc: prior.remind?.[target.id]?.remindAtUtc ?? null,
        },
      ],
    } satisfies LastAction);
    deps.logger.info("db.action", { action: "complete_task", taskId: target.id });
    const extra =
      result.nextOccurrenceAt !== null
        ? ` Next one is set for ${formatLocal(result.nextOccurrenceAt, tz)}.`
        : "";
    await reply(deps, to, `Done: ${target.title}.${extra}`, now, inbound.waMessageId);
    return;
  }

  // Build the mutate plan for snooze/reschedule/rename/delete.
  const planResult = buildCommandPlan(deps, parsed, target, now, tz);
  if (planResult.kind === "clarify") {
    await reply(deps, to, `Could you clarify — ${planResult.reason}?`, now, inbound.waMessageId);
    return;
  }

  const prior = capturePrior([target]);
  const outcome = await applyPlan(deps, planResult.plan, prior, now);
  if (!outcome.ok) {
    await reply(
      deps,
      to,
      "That change didn't save, so nothing was altered. Please try again.",
      now,
      inbound.waMessageId,
    );
    return;
  }
  await storeUndo(deps, planResult.plan, prior, outcome.createdTaskIds);
  await reply(
    deps,
    to,
    confirmCommand(parsed.op, target.title, planResult.plan, tz),
    now,
    inbound.waMessageId,
  );
}

/** Build the plan for a non-done command, resolving snooze/reschedule times. */
function buildCommandPlan(
  deps: InboundDeps,
  parsed: Extract<ParsedMessage, { intent: "command" }>,
  target: Task,
  now: Date,
  tz: string,
):
  | { kind: "plan"; plan: Plan }
  | { kind: "clarify"; reason: string } {
  switch (parsed.op) {
    case "delete":
      return { kind: "plan", plan: [{ type: "delete_task", taskId: target.id }] };
    case "rename": {
      const title = parsed.params?.title;
      if (title === undefined || title.trim() === "") {
        return { kind: "clarify", reason: "what should I rename it to" };
      }
      return {
        kind: "plan",
        plan: [{ type: "rename_task", taskId: target.id, title }],
      };
    }
    case "snooze": {
      // Try a bare interval first, then a date/time phrase, else default +1h.
      const intervalPhrase = parsed.params?.intervalPhrase;
      let remindAtUtc: Date | null = null;
      if (intervalPhrase !== undefined) {
        const ms = parseInterval(intervalPhrase);
        if (ms !== null) {
          remindAtUtc = new Date(now.getTime() + ms);
        }
      }
      if (remindAtUtc === null && parsed.params?.datePhrase !== undefined) {
        const when = resolveWhen(
          parsed.params.datePhrase,
          parsed.params.timePhrase,
          now,
          tz,
          parseDefault(deps),
        );
        if (when.kind === "timed") {
          remindAtUtc = when.remindAtUtc;
        } else if (when.kind === "clarify") {
          return { kind: "clarify", reason: when.reason };
        }
      }
      if (remindAtUtc === null) {
        remindAtUtc = new Date(now.getTime() + 3_600_000); // default +1h (R4.3)
      }
      return {
        kind: "plan",
        plan: [{ type: "snooze_task", taskId: target.id, remindAtUtc }],
      };
    }
    case "reschedule": {
      const when = resolveWhen(
        parsed.params?.datePhrase ?? parsed.params?.intervalPhrase,
        parsed.params?.timePhrase,
        now,
        tz,
        parseDefault(deps),
      );
      if (when.kind !== "timed") {
        return {
          kind: "clarify",
          reason:
            when.kind === "clarify" ? when.reason : "what new time should I set",
        };
      }
      return {
        kind: "plan",
        plan: [
          { type: "reschedule_task", taskId: target.id, remindAtUtc: when.remindAtUtc },
        ],
      };
    }
    default:
      return { kind: "clarify", reason: "I didn't understand that change" };
  }
}

function parseDefault(deps: InboundDeps): { h: number; mi: number } {
  const [h, mi] = deps.env.defaultReminderTime.split(":");
  return { h: Number(h), mi: Number(mi) };
}

function confirmCommand(
  op: string,
  title: string,
  plan: Plan,
  tz: string,
): string {
  const action = plan[0];
  switch (op) {
    case "delete":
      return `Deleted: ${title}.`;
    case "rename":
      return action !== undefined && action.type === "rename_task"
        ? `Renamed to: ${action.title}.`
        : `Renamed: ${title}.`;
    case "snooze":
      return action !== undefined && action.type === "snooze_task"
        ? `Snoozed ${title} to ${formatLocal(action.remindAtUtc, tz)}.`
        : `Snoozed: ${title}.`;
    case "reschedule":
      return action !== undefined && action.type === "reschedule_task"
        ? `Rescheduled ${title} to ${formatLocal(action.remindAtUtc, tz)}.`
        : `Rescheduled: ${title}.`;
    default:
      return `Updated: ${title}.`;
  }
}

// --- undo -----------------------------------------------------------------

async function applyUndo(
  deps: InboundDeps,
  to: string,
  inbound: InboundMessage,
  now: Date,
): Promise<void> {
  const raw = await getStateKey(deps.db, "last_action");
  if (raw === null || raw === undefined || typeof raw !== "object") {
    await reply(deps, to, "There's nothing to undo.", now, inbound.waMessageId);
    return;
  }
  const last = raw as LastAction;
  if (!Array.isArray(last.inverse) || last.inverse.length === 0) {
    await reply(deps, to, "There's nothing to undo.", now, inbound.waMessageId);
    return;
  }
  const outcome = await applyPlan(deps, last.inverse, {}, now);
  if (!outcome.ok) {
    await reply(
      deps,
      to,
      "I couldn't undo that; the previous state is unchanged.",
      now,
      inbound.waMessageId,
    );
    return;
  }
  await upsertStateKey(deps.db, "last_action", null);
  await reply(deps, to, `Undone — ${last.description}.`, now, inbound.waMessageId);
}

// --- query buckets --------------------------------------------------------

async function answerQuery(
  deps: InboundDeps,
  bucket: string,
  openTasks: Task[],
  now: Date,
  tz: string,
  to: string,
  inbound: InboundMessage,
): Promise<void> {
  const matched = filterBucket(bucket, openTasks, now, tz);
  if (matched.length === 0) {
    await reply(deps, to, "Nothing matches that.", now, inbound.waMessageId);
    return;
  }
  const lines = matched
    .map((t) => {
      const when = t.dueAt === null ? "no date" : formatLocal(t.dueAt, tz);
      return `• ${t.title} — ${when}`;
    })
    .join("\n");
  await reply(deps, to, lines, now, inbound.waMessageId);
}

/** Buckets computed in LOCAL time (design §1, R5.1). */
function filterBucket(
  bucket: string,
  openTasks: Task[],
  now: Date,
  tz: string,
): Task[] {
  const todayKey = localDayKey(now, tz);
  const tomorrowKey = localDayKey(new Date(now.getTime() + 86_400_000), tz);
  const weekEnd = endOfUpcomingSunday(now, tz);
  switch (bucket) {
    case "pending":
      return openTasks;
    case "today":
      return openTasks.filter(
        (t) => t.dueAt !== null && localDayKey(t.dueAt, tz) === todayKey,
      );
    case "tomorrow":
      return openTasks.filter(
        (t) => t.dueAt !== null && localDayKey(t.dueAt, tz) === tomorrowKey,
      );
    case "this_week":
      return openTasks.filter(
        (t) =>
          t.dueAt !== null &&
          t.dueAt.getTime() >= now.getTime() &&
          t.dueAt.getTime() <= weekEnd.getTime(),
      );
    case "overdue":
      return openTasks.filter(
        (t) => t.dueAt !== null && t.dueAt.getTime() < now.getTime(),
      );
    default:
      return [];
  }
}

/** Local now through the end of the upcoming local Sunday (23:59:59 local). */
function endOfUpcomingSunday(now: Date, tz: string): Date {
  const p = toLocalParts(now, tz);
  const weekday = new Date(Date.UTC(p.y, p.mo - 1, p.d)).getUTCDay(); // 0=Sun
  const daysUntilSunday = weekday === 0 ? 0 : 7 - weekday;
  // The local calendar day of the upcoming Sunday.
  const sundayMs =
    Date.UTC(p.y, p.mo - 1, p.d) + daysUntilSunday * 86_400_000;
  const sunday = new Date(sundayMs);
  // 23:59 local on that Sunday, converted back to a UTC instant.
  return localDateTimeToUtc(
    {
      y: sunday.getUTCFullYear(),
      mo: sunday.getUTCMonth() + 1,
      d: sunday.getUTCDate(),
      h: 23,
      mi: 59,
    },
    tz,
  );
}

// --- history --------------------------------------------------------------

async function answerHistory(
  deps: InboundDeps,
  query: string,
  to: string,
  inbound: InboundMessage,
  now: Date,
): Promise<void> {
  const hits = await fullTextSearch(deps.db, query);
  if (hits.length === 0) {
    await reply(deps, to, "I have no record of that", now, inbound.waMessageId);
    return;
  }
  const lines = hits.slice(0, 10).map((h) => `• ${h.text}`).join("\n");
  await reply(deps, to, lines, now, inbound.waMessageId);
}

// --- set timezone ---------------------------------------------------------

async function applySetTimezone(
  deps: InboundDeps,
  zonePhrase: string,
  to: string,
  inbound: InboundMessage,
  now: Date,
): Promise<void> {
  const zone = zonePhrase.trim();
  let valid = true;
  try {
    // Throws RangeError on an invalid IANA zone.
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
  } catch {
    valid = false;
  }
  if (!valid) {
    await reply(
      deps,
      to,
      `I didn't recognise "${zonePhrase}" as a timezone. Could you give an IANA name like Asia/Kolkata?`,
      now,
      inbound.waMessageId,
    );
    return;
  }
  // Existing tasks keep their absolute UTC time; only future parsing changes.
  await upsertStateKey(deps.db, "timezone", zone);
  await reply(deps, to, `Timezone set to ${zone}.`, now, inbound.waMessageId);
}

// --- question -------------------------------------------------------------

async function answerQuestion(
  deps: InboundDeps,
  text: string,
  dayKey: string,
  now: Date,
  tz: string,
  to: string,
  inbound: InboundMessage,
): Promise<void> {
  const counters = await readCounters(deps, dayKey);
  if (counters.llmCalls >= deps.env.dailyLlmCallCap) {
    if (await shouldNotifyCapHit(deps.db, dayKey)) {
      await reply(
        deps,
        to,
        "I've hit my daily limit for answering questions. Reminders still run.",
        now,
        inbound.waMessageId,
      );
    }
    return;
  }
  counters.llmCalls += 1;
  await writeCounters(deps, dayKey, counters);
  let answer: string;
  try {
    answer = await deps.llm.generateJson(
      `Answer this question briefly in <=120 words. Return JSON {"answer": string}.\nQuestion: ${text}`,
      { type: "object", properties: { answer: { type: "string" } } },
    );
    const parsed = JSON.parse(answer) as { answer?: unknown };
    answer = typeof parsed.answer === "string" ? parsed.answer : answer;
  } catch {
    await reply(
      deps,
      to,
      "I couldn't answer that just now. Want me to save a reminder about it instead?",
      now,
      inbound.waMessageId,
    );
    return;
  }
  const capped = capWords(answer, 120);
  await reply(
    deps,
    to,
    `${capped}\n\nWant me to save a related reminder?`,
    now,
    inbound.waMessageId,
  );
}

function capWords(text: string, max: number): string {
  const words = text.trim().split(/\s+/);
  if (words.length <= max) {
    return text.trim();
  }
  return words.slice(0, max).join(" ") + "…";
}

// --- button taps (Done / Snooze 1h / Tomorrow) ----------------------------

async function handleButton(
  deps: InboundDeps,
  inbound: InboundMessage,
  openTasks: Task[],
  now: Date,
  tz: string,
  to: string,
): Promise<void> {
  const match = matchTask(
    {
      buttonTaskId: inbound.buttonPayload,
      repliedTaskId: inbound.replyToMessageId,
    },
    openTasks as OpenTask[],
  );
  // The button payload itself is the action; the target is the replied task.
  const payload = inbound.buttonPayload ?? "";
  if (match.kind !== "one") {
    await reply(
      deps,
      to,
      "I couldn't tell which task that was for. Could you say which one?",
      now,
      inbound.waMessageId,
    );
    return;
  }
  const target = openTasks.find((t) => t.id === match.task.id)!;
  if (payload === "done") {
    const result = await completeTask(deps.db, target, now);
    const extra =
      result.nextOccurrenceAt !== null
        ? ` Next one is set for ${formatLocal(result.nextOccurrenceAt, tz)}.`
        : "";
    await reply(deps, to, `Done: ${target.title}.${extra}`, now, inbound.waMessageId);
    return;
  }
  const remindAtUtc =
    payload === "tomorrow"
      ? new Date(now.getTime() + 86_400_000)
      : new Date(now.getTime() + 3_600_000);
  await updateTaskFields(deps.db, target.id, { remindAt: remindAtUtc, snoozedUntil: remindAtUtc });
  await reply(
    deps,
    to,
    `Snoozed ${target.title} to ${formatLocal(remindAtUtc, tz)}.`,
    now,
    inbound.waMessageId,
  );
}

// --- plan application (write-before-confirm) ------------------------------

interface ApplyOutcome {
  ok: boolean;
  /** Ids of tasks created by this plan, in create-action order. */
  createdTaskIds: string[];
  /** Whether a delete_note matched and removed something. */
  noteDeleted: boolean;
}

/**
 * Execute a plan's actions in order (R9.1). Captures no prior state itself;
 * `prior` is passed by the caller for undo. Returns `ok:false` the moment a
 * write fails so the caller sends a failure message and NO success echo.
 */
async function applyPlan(
  deps: InboundDeps,
  plan: Plan,
  _prior: PriorState,
  now: Date,
): Promise<ApplyOutcome> {
  const createdTaskIds: string[] = [];
  let noteDeleted = false;
  try {
    for (const action of plan) {
      await applyAction(deps, action, createdTaskIds, now, (deleted) => {
        noteDeleted = noteDeleted || deleted;
      });
      deps.logger.info("db.action", { action: action.type });
    }
  } catch {
    return { ok: false, createdTaskIds, noteDeleted };
  }
  return { ok: true, createdTaskIds, noteDeleted };
}

async function applyAction(
  deps: InboundDeps,
  action: Action,
  createdTaskIds: string[],
  now: Date,
  markNoteDeleted: (deleted: boolean) => void,
): Promise<void> {
  switch (action.type) {
    case "create_task": {
      const row = await createTask(deps.db, {
        title: action.title,
        category: action.category,
        status: "pending",
        dueAt: action.dueAtUtc,
        remindAt: action.remindAtUtc,
        rrule: action.rrule,
      });
      createdTaskIds.push(row.id);
      return;
    }
    case "complete_task":
      await ensureUpdated(await updateTaskStatus(deps.db, action.taskId, "done", now));
      return;
    case "snooze_task":
      await ensureUpdated(
        await updateTaskFields(deps.db, action.taskId, {
          remindAt: action.remindAtUtc,
          snoozedUntil: action.remindAtUtc,
        }),
      );
      return;
    case "reschedule_task":
      await ensureUpdated(
        await updateTaskFields(deps.db, action.taskId, {
          remindAt: action.remindAtUtc,
          dueAt: action.remindAtUtc,
          snoozedUntil: null,
        }),
      );
      return;
    case "rename_task":
      await ensureUpdated(
        await updateTaskFields(deps.db, action.taskId, { title: action.title }),
      );
      return;
    case "delete_task":
      await ensureUpdated(
        await updateTaskStatus(deps.db, action.taskId, "cancelled", null),
      );
      return;
    case "create_note":
      await createNote(deps.db, action.text);
      return;
    case "delete_note": {
      const hits = await fullTextSearch(deps.db, action.text);
      const exact = hits.find((h) => h.source === "note");
      markNoteDeleted(exact !== undefined);
      return;
    }
    case "reopen_task":
      await updateTaskFields(deps.db, action.taskId, {
        status: "pending",
        completedAt: null,
        remindAt: action.remindAtUtc,
      });
      return;
    case "restore_task":
      await updateTaskFields(deps.db, action.taskId, {
        status: action.status,
        remindAt: action.remindAtUtc,
        snoozedUntil: action.snoozedUntilUtc,
        completedAt: null,
      });
      return;
    case "cancel_task":
      await updateTaskStatus(deps.db, action.taskId, "cancelled", null);
      return;
    case "restore_task_title":
      await updateTaskFields(deps.db, action.taskId, { title: action.title });
      return;
    case "restore_task_remind":
      await updateTaskFields(deps.db, action.taskId, {
        remindAt: action.remindAtUtc,
        snoozedUntil: action.snoozedUntilUtc,
      });
      return;
  }
}

/** Throw when an update touched no row so the plan reports a write failure. */
async function ensureUpdated(row: Task | undefined): Promise<void> {
  if (row === undefined) {
    throw new Error("update affected no row");
  }
}

// --- undo bookkeeping -----------------------------------------------------

/** Capture the reversible prior state of the given tasks for undo. */
function capturePrior(tasks: Task[]): PriorState {
  const status: Record<string, string> = {};
  const title: Record<string, string> = {};
  const remind: Record<string, { remindAtUtc: Date | null; snoozedUntilUtc: Date | null }> = {};
  for (const t of tasks) {
    status[t.id] = t.status;
    title[t.id] = t.title;
    remind[t.id] = { remindAtUtc: t.remindAt, snoozedUntilUtc: t.snoozedUntil };
  }
  return { status, title, remind };
}

/**
 * Store the single-level undo payload (R4.7). For a capture, computeInverse
 * emits `cancel_task` placeholders with empty ids; substitute the REAL created
 * ids before persisting.
 */
async function storeUndo(
  deps: InboundDeps,
  plan: Plan,
  prior: PriorState,
  createdTaskIds: string[],
): Promise<void> {
  const inverse = computeInverse(plan, prior);
  if (inverse === null) {
    return;
  }
  let created = 0;
  const substituted: Action[] = inverse.inverse.map((a) => {
    if (a.type === "cancel_task" && a.taskId === "") {
      const id = createdTaskIds[created] ?? "";
      created += 1;
      return { type: "cancel_task", taskId: id };
    }
    return a;
  });
  await upsertStateKey(deps.db, "last_action", {
    description: inverse.description,
    inverse: substituted,
  } satisfies LastAction);
}

// --- formatting -----------------------------------------------------------

function formatLocal(date: Date, tz: string): string {
  const p = toLocalParts(date, tz);
  const mo = String(p.mo).padStart(2, "0");
  const d = String(p.d).padStart(2, "0");
  const h = String(p.h).padStart(2, "0");
  const mi = String(p.mi).padStart(2, "0");
  return `${p.y}-${mo}-${d} ${h}:${mi}`;
}
