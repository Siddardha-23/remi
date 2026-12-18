import { toLocalParts } from "../../lib/time";

/**
 * Pure per-call context assembly (design §8, R7.1-R7.3). Builds the context
 * object for an LLM call entirely from DB rows passed in as a `snapshot`, in a
 * fixed order, and truncates the recent chat oldest-first to stay under the
 * token budget. No I/O, no real clock: `now` and `tz` are parameters.
 *
 * Section order (design §8):
 *   1. header     — current local date, time, weekday, timezone
 *   2. open tasks — <=30, nearest-due first
 *   3. notes      — 20 most recent
 *   4. reply quote — the quoted message + its task, when present
 *   5. recent chat — last 10 messages, oldest-first (truncated first)
 */

/** Target budget in tokens (design §8). */
export const TOKEN_BUDGET = 2000;

/** Cheap, deterministic token estimate: chars / 4 (design §8). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** A task as the context cares about it. */
export interface ContextTask {
  id: string;
  title: string;
  /** Due instant (UTC) or null when undated. */
  dueAt: Date | null;
  status: string;
}

/** A note row. */
export interface ContextNote {
  id: string;
  text: string;
}

/** A chat message (either direction). */
export interface ContextMessage {
  id: string;
  direction: "in" | "out";
  body: string;
  createdAt: Date;
}

/** The replied-to quote (R7.3): the quoted message and its related task. */
export interface ReplyQuote {
  message: ContextMessage;
  task: ContextTask | null;
}

/**
 * Raw inputs for assembly. Callers pass rows already fetched (nearest-due open
 * tasks, recent notes, recent chat oldest-first or any order). Assembly sorts,
 * caps, and formats.
 */
export interface ContextSnapshot {
  openTasks: ContextTask[];
  notes: ContextNote[];
  replyQuote?: ReplyQuote;
  /** Recent chat messages (any order); assembly sorts oldest-first. */
  recentChat: ContextMessage[];
}

/** The rendered header line parts. */
export interface ContextHeader {
  localDate: string; // YYYY-MM-DD
  localTime: string; // HH:MM
  weekday: string; // e.g. "Monday"
  timezone: string;
}

/** The assembled context object (design §8). */
export interface ContextObject {
  header: ContextHeader;
  openTasks: ContextTask[];
  notes: ContextNote[];
  replyQuote?: ReplyQuote;
  recentChat: ContextMessage[];
  /** Estimated token count of the serialized object. */
  estimatedTokens: number;
}

const MAX_OPEN_TASKS = 30;
const MAX_NOTES = 20;
const MAX_RECENT_CHAT = 10;

const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function buildHeader(now: Date, tz: string): ContextHeader {
  const p = toLocalParts(now, tz);
  const weekdayIndex = new Date(
    Date.UTC(p.y, p.mo - 1, p.d),
  ).getUTCDay();
  return {
    localDate: `${p.y}-${pad2(p.mo)}-${pad2(p.d)}`,
    localTime: `${pad2(p.h)}:${pad2(p.mi)}`,
    weekday: WEEKDAY_NAMES[weekdayIndex]!,
    timezone: tz,
  };
}

/** Compare by due date, nulls (undated) last. */
function byDueNullsLast(a: ContextTask, b: ContextTask): number {
  if (a.dueAt === null && b.dueAt === null) {
    return 0;
  }
  if (a.dueAt === null) {
    return 1;
  }
  if (b.dueAt === null) {
    return -1;
  }
  return a.dueAt.getTime() - b.dueAt.getTime();
}

/** Serialize a task for token estimation and prompt building. */
function taskLine(t: ContextTask): string {
  const due = t.dueAt === null ? "no date" : t.dueAt.toISOString();
  return `[${t.id}] ${t.title} (due ${due}, ${t.status})`;
}

function noteLine(n: ContextNote): string {
  return `- ${n.text}`;
}

function chatLine(m: ContextMessage): string {
  return `${m.direction === "in" ? "owner" : "remi"}: ${m.body}`;
}

/** Estimate tokens of everything except the recent chat (the fixed parts). */
function fixedPartsText(obj: {
  header: ContextHeader;
  openTasks: ContextTask[];
  notes: ContextNote[];
  replyQuote?: ReplyQuote;
}): string {
  const parts: string[] = [];
  parts.push(
    `${obj.header.weekday} ${obj.header.localDate} ${obj.header.localTime} ${obj.header.timezone}`,
  );
  for (const t of obj.openTasks) {
    parts.push(taskLine(t));
  }
  for (const n of obj.notes) {
    parts.push(noteLine(n));
  }
  if (obj.replyQuote !== undefined) {
    parts.push(chatLine(obj.replyQuote.message));
    if (obj.replyQuote.task !== null) {
      parts.push(taskLine(obj.replyQuote.task));
    }
  }
  return parts.join("\n");
}

/**
 * Assemble the context object. Fixed parts (header, open tasks, notes, reply
 * quote) are always retained; the recent chat is capped at 10 and then
 * truncated oldest-first until the whole thing fits the token budget (R7.2).
 */
export function assembleContext(
  snapshot: ContextSnapshot,
  now: Date,
  tz: string,
): ContextObject {
  const header = buildHeader(now, tz);

  const openTasks = [...snapshot.openTasks]
    .sort(byDueNullsLast)
    .slice(0, MAX_OPEN_TASKS);

  const notes = snapshot.notes.slice(0, MAX_NOTES);

  // Oldest-first, keep the newest MAX_RECENT_CHAT.
  const sortedChat = [...snapshot.recentChat].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
  );
  let recentChat =
    sortedChat.length > MAX_RECENT_CHAT
      ? sortedChat.slice(sortedChat.length - MAX_RECENT_CHAT)
      : sortedChat;

  const fixedText = fixedPartsText({
    header,
    openTasks,
    notes,
    replyQuote: snapshot.replyQuote,
  });
  const fixedTokens = estimateTokens(fixedText);

  // Drop oldest chat messages until we fit the budget. Fixed parts always stay.
  const chatTokens = (msgs: ContextMessage[]): number =>
    estimateTokens(msgs.map(chatLine).join("\n"));

  while (
    recentChat.length > 0 &&
    fixedTokens + chatTokens(recentChat) > TOKEN_BUDGET
  ) {
    recentChat = recentChat.slice(1);
  }

  const estimatedTokens = fixedTokens + chatTokens(recentChat);

  const result: ContextObject = {
    header,
    openTasks,
    notes,
    recentChat,
    estimatedTokens,
  };
  if (snapshot.replyQuote !== undefined) {
    result.replyQuote = snapshot.replyQuote;
  }
  return result;
}
