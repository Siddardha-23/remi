/**
 * Structured JSON-line logger (R9.3). One correlation id per inbound message /
 * per tick. Secrets are redacted by key name and by an explicit `secret` tag;
 * no full tokens ever reach the logs (design section 9).
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

export type LogFields = Record<string, unknown>;

export interface LogEntry {
  correlationId: string;
  level: LogLevel;
  event: string;
  fields?: LogFields;
}

const REDACTED = "[redacted]";

/** Key substrings that mark a field as sensitive, matched case-insensitively. */
const SECRET_KEY_DENYLIST = [
  "token",
  "secret",
  "key",
  "signature",
  "authorization",
  "credential",
] as const;

function keyLooksSecret(key: string): boolean {
  const lower = key.toLowerCase();
  return SECRET_KEY_DENYLIST.some((needle) => lower.includes(needle));
}

/**
 * Deep-redact a value. Any object entry whose key looks secret, and any entry
 * nested under a key literally named `secret`, is replaced with `[redacted]`.
 */
function redact(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redact(item));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = keyLooksSecret(k) ? REDACTED : redact(v);
    }
    return out;
  }
  return value;
}

/**
 * Pure: turn a log entry into a single JSON line (no trailing newline). Adds an
 * ISO timestamp and redacts secret fields. Deterministic given its input.
 */
export function formatLogLine(
  entry: LogEntry,
  timestamp = new Date(0).toISOString(),
): string {
  const base: Record<string, unknown> = {
    ts: timestamp,
    level: entry.level,
    correlationId: entry.correlationId,
    event: entry.event,
  };
  if (entry.fields !== undefined) {
    base.fields = redact(entry.fields);
  }
  return JSON.stringify(base);
}

export type LogSink = (line: string) => void;

export interface Logger {
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

/**
 * Create a logger bound to a correlation id. The sink defaults to console.log;
 * tests inject a capturing sink so no real I/O happens.
 */
export function createLogger(
  correlationId: string,
  sink: LogSink = console.log,
  now: () => string = () => new Date().toISOString(),
): Logger {
  const emit = (level: LogLevel, event: string, fields?: LogFields): void => {
    sink(formatLogLine({ correlationId, level, event, fields }, now()));
  };
  return {
    debug: (event, fields) => emit("debug", event, fields),
    info: (event, fields) => emit("info", event, fields),
    warn: (event, fields) => emit("warn", event, fields),
    error: (event, fields) => emit("error", event, fields),
  };
}
