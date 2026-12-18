import { z } from "zod";

/**
 * Validated environment access. This is the ONLY place `process.env` is read
 * (structure.md). Everything else imports the `env` accessor or calls
 * `parseEnv` directly in tests. Secrets never leave this module in logs.
 */

/** Thrown when required environment keys are missing or invalid. */
export class EnvValidationError extends Error {
  readonly missingKeys: string[];

  constructor(missingKeys: string[], message: string) {
    super(message);
    this.name = "EnvValidationError";
    this.missingKeys = missingKeys;
  }
}

const nonEmpty = z.string().min(1);

/**
 * A base64-encoded service-account key JSON (Vertex ADC). Validated fail-fast at
 * startup: it must be non-empty and must base64-decode to parseable JSON, so a
 * mangled credential is caught here, not on the first LLM call.
 */
const base64Json = nonEmpty.refine(
  (value) => {
    try {
      JSON.parse(Buffer.from(value, "base64").toString("utf8"));
      return true;
    } catch {
      return false;
    }
  },
  { message: "must be base64-encoded JSON" },
);

/**
 * Zod schema covering every key in tech.md. Required keys use `.min(1)` so an
 * empty string is treated as missing; optional-with-default keys fall back.
 */
export const envSchema = z.object({
  OWNER_PHONE: nonEmpty,
  USER_TZ: nonEmpty.default("America/Phoenix"),
  WHATSAPP_TOKEN: nonEmpty,
  WHATSAPP_PHONE_NUMBER_ID: nonEmpty,
  WHATSAPP_APP_SECRET: nonEmpty,
  WHATSAPP_VERIFY_TOKEN: nonEmpty,
  GOOGLE_VERTEX_PROJECT: nonEmpty,
  GOOGLE_VERTEX_LOCATION: nonEmpty,
  GOOGLE_VERTEX_CREDENTIALS_JSON: base64Json,
  GEMINI_MODEL: nonEmpty.default("gemini-flash-lite-latest"),
  DATABASE_URL: nonEmpty,
  QSTASH_CURRENT_SIGNING_KEY: nonEmpty,
  QSTASH_NEXT_SIGNING_KEY: nonEmpty,
  QSTASH_TOKEN: nonEmpty,
  QSTASH_URL: nonEmpty.optional(),
  DEFAULT_REMINDER_TIME: nonEmpty.default("09:00"),
  DAILY_LLM_CALL_CAP: z.coerce.number().int().positive(),
  MAX_TEMPLATES_PER_DAY: z.coerce.number().int().positive().default(15),
});

export type Env = z.infer<typeof envSchema>;

/**
 * Pure: parse and validate an env-like source. Throws {@link EnvValidationError}
 * listing every offending key when validation fails. No I/O, no process.env.
 */
export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const keys = Array.from(
      new Set(
        result.error.issues.map((issue) =>
          issue.path.length > 0 ? String(issue.path[0]) : "(root)",
        ),
      ),
    ).sort();
    throw new EnvValidationError(
      keys,
      `Invalid or missing environment variables: ${keys.join(", ")}`,
    );
  }
  return result.data;
}

let cached: Env | undefined;

/**
 * Lazily-validated accessor. Reads and validates `process.env` on first access,
 * then caches. Call sites get a fully-typed, defaulted {@link Env}.
 */
export function env(): Env {
  if (cached === undefined) {
    cached = parseEnv(process.env);
  }
  return cached;
}

/** Test-only: clear the cached env so the next `env()` re-reads the source. */
export function resetEnvCache(): void {
  cached = undefined;
}
