/**
 * Shared daily-cap bookkeeping (design §7, R6.2/R8.4). Both the inbound service
 * (LLM daily cap) and the tick service (template daily cap) must notify the
 * owner exactly ONCE when a cap is first hit in a local day, then degrade
 * silently for the rest of that day. Keeping the "notify once" flag in one
 * place means the two services stay consistent.
 *
 * The flag lives inside the per-day counters singleton under
 * `state` key `counters:<localDayKey>` as a boolean `capsNotified`, so it rolls
 * over automatically with the local day and needs no separate cleanup.
 */

import { getStateKey, upsertStateKey } from "../adapters/db/queries";
import type { Database } from "../adapters/db/client";

/** Shape of the per-day counters singleton shared by inbound + tick. */
export interface DayCounters {
  /** LLM calls made today (tracked by the inbound service). */
  llmCalls: number;
  /** Templates sent today (tracked by the tick service). */
  templatesSent: number;
  /** True once the owner has been told a cap was hit today. */
  capsNotified: boolean;
}

/** Coerce an unknown `state` value into a complete {@link DayCounters}. */
function coerce(raw: unknown): DayCounters {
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

/** Read the per-day counters for `dayKey` (all-zero default when absent). */
export async function readDayCounters(
  db: Database,
  dayKey: string,
): Promise<DayCounters> {
  return coerce(await getStateKey(db, `counters:${dayKey}`));
}

/** Persist the per-day counters for `dayKey`. */
export async function writeDayCounters(
  db: Database,
  dayKey: string,
  counters: DayCounters,
): Promise<void> {
  await upsertStateKey(db, `counters:${dayKey}`, counters);
}

/**
 * Record that a cap was hit today and report whether this is the FIRST hit of
 * the local day (so the caller should notify the owner). Idempotent: the first
 * call in a day returns `true` and sets `capsNotified`; every later call that
 * day returns `false`.
 */
export async function shouldNotifyCapHit(
  db: Database,
  dayKey: string,
): Promise<boolean> {
  const counters = await readDayCounters(db, dayKey);
  if (counters.capsNotified) {
    return false;
  }
  counters.capsNotified = true;
  await writeDayCounters(db, dayKey, counters);
  return true;
}
