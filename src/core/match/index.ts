/**
 * Pure task matching (design §5.1, R4.1, R4.2). Resolves a reference in an
 * inbound message to zero, one, or many open tasks, in priority order:
 *
 *   1. an explicit button payload task id,
 *   2. the task related to a replied-to message,
 *   3. a ranked keyword match over open-task titles.
 *
 * 0 matches -> `none` (ask); 1 -> `one` (act); >=2 -> `many` (numbered
 * clarify, change nothing). No I/O: the open-task snapshot is passed in.
 */

/** The minimal open-task shape matching needs (a DB `Task` satisfies it). */
export interface OpenTask {
  id: string;
  title: string;
}

/** What the inbound message offers for resolving the target task. */
export interface MatchInput {
  /** Task id from a tapped quick-reply button, if any. */
  buttonTaskId?: string;
  /** Task id related to the replied-to message (context.id), if any. */
  repliedTaskId?: string;
  /** Free-text the owner used to refer to the task. */
  text?: string;
}

export type MatchResult<T extends OpenTask> =
  | { kind: "none" }
  | { kind: "one"; task: T }
  | { kind: "many"; candidates: T[] };

/** A ranked candidate: the task plus its keyword-overlap score. */
interface Scored<T extends OpenTask> {
  task: T;
  score: number;
}

/** Lowercase alphanumeric tokens of length >= 2, ignoring common stopwords. */
const STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "to",
  "of",
  "for",
  "my",
  "that",
  "this",
  "it",
  "is",
  "on",
  "at",
  "in",
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

/**
 * Resolve the referenced task. `openTasks` is the current open-task snapshot.
 */
export function matchTask<T extends OpenTask>(
  input: MatchInput,
  openTasks: readonly T[],
): MatchResult<T> {
  // 1. Button payload id wins outright when it points at an open task.
  if (input.buttonTaskId !== undefined) {
    const task = openTasks.find((t) => t.id === input.buttonTaskId);
    if (task !== undefined) {
      return { kind: "one", task };
    }
  }

  // 2. Replied-to message's related task, when still open.
  if (input.repliedTaskId !== undefined) {
    const task = openTasks.find((t) => t.id === input.repliedTaskId);
    if (task !== undefined) {
      return { kind: "one", task };
    }
  }

  // 3. Ranked keyword overlap over titles.
  if (input.text === undefined || input.text.trim() === "") {
    return { kind: "none" };
  }
  const queryTokens = new Set(tokenize(input.text));
  if (queryTokens.size === 0) {
    return { kind: "none" };
  }

  const scored: Scored<T>[] = [];
  for (const task of openTasks) {
    const titleTokens = new Set(tokenize(task.title));
    let score = 0;
    for (const token of queryTokens) {
      if (titleTokens.has(token)) {
        score += 1;
      }
    }
    if (score > 0) {
      scored.push({ task, score });
    }
  }

  if (scored.length === 0) {
    return { kind: "none" };
  }

  scored.sort((a, b) => b.score - a.score);
  const topScore = scored[0]!.score;
  const top = scored.filter((s) => s.score === topScore);

  if (top.length === 1) {
    return { kind: "one", task: top[0]!.task };
  }
  return { kind: "many", candidates: top.map((s) => s.task) };
}
