import { z } from "zod";

/**
 * Zod schema for the single JSON object the LLM returns describing the owner's
 * message (design §2.1, R2.2, R9.2). The model emits *fields and phrases only*:
 * it never resolves a date/time phrase to a timestamp and never invents a task
 * id. Code (core/parse/resolve, core/match) does the resolution. Invalid output
 * is treated as an LLM failure (R9.2).
 */

/** Task categories are free-form text; the model may omit them. */
const categorySchema = z.string().min(1).optional();

/** One extracted to-do from a capture message. Phrases are raw, not resolved. */
export const captureItemSchema = z.object({
  title: z.string().min(1),
  datePhrase: z.string().optional(),
  timePhrase: z.string().optional(),
  recurrencePhrase: z.string().optional(),
  category: categorySchema,
});
export type CaptureItem = z.infer<typeof captureItemSchema>;

/** The five query buckets (design §1, R5.1). */
export const queryBucketSchema = z.enum([
  "pending",
  "today",
  "tomorrow",
  "this_week",
  "overdue",
]);
export type QueryBucket = z.infer<typeof queryBucketSchema>;

/** Reversible command operations (R4.1-R4.7). */
export const commandOpSchema = z.enum([
  "done",
  "snooze",
  "reschedule",
  "rename",
  "delete",
  "undo",
]);
export type CommandOp = z.infer<typeof commandOpSchema>;

/**
 * A free-text reference to a task the model picked out of the message. Code
 * resolves it to a task id (core/match); the model never supplies an id.
 */
export const taskReferenceSchema = z.object({
  /** Free-text description, e.g. "the electricity bill". */
  text: z.string().optional(),
  /** 1-based position when the owner said "the first one" etc. */
  position: z.number().int().positive().optional(),
});
export type TaskReference = z.infer<typeof taskReferenceSchema>;

/** Parameters a command may carry (new date/time phrases, interval, title). */
export const commandParamsSchema = z.object({
  datePhrase: z.string().optional(),
  timePhrase: z.string().optional(),
  /** Snooze interval phrase, e.g. "1 hour", "tomorrow". */
  intervalPhrase: z.string().optional(),
  /** New title for a rename. */
  title: z.string().optional(),
});
export type CommandParams = z.infer<typeof commandParamsSchema>;

const captureSchema = z.object({
  intent: z.literal("capture"),
  items: z.array(captureItemSchema).min(1),
});

const commandSchema = z.object({
  intent: z.literal("command"),
  op: commandOpSchema,
  reference: taskReferenceSchema.optional(),
  params: commandParamsSchema.optional(),
});

const querySchema = z.object({
  intent: z.literal("query"),
  bucket: queryBucketSchema,
});

const historySchema = z.object({
  intent: z.literal("history"),
  /** Free-text question; code runs the full-text search (R7.4). */
  query: z.string().min(1),
});

const questionSchema = z.object({
  intent: z.literal("question"),
  text: z.string().min(1),
});

const setTimezoneSchema = z.object({
  intent: z.literal("set_timezone"),
  /** IANA name or city phrase; code resolves/validates (R2.7). */
  zonePhrase: z.string().min(1),
});

const rememberSchema = z.object({
  intent: z.literal("remember"),
  text: z.string().min(1),
});

const forgetSchema = z.object({
  intent: z.literal("forget"),
  text: z.string().min(1),
});

/**
 * The full parsed-message schema: a discriminated union over `intent`. Parsing
 * malformed input yields a usable `ZodError`.
 */
export const parsedMessageSchema = z.discriminatedUnion("intent", [
  captureSchema,
  commandSchema,
  querySchema,
  historySchema,
  questionSchema,
  setTimezoneSchema,
  rememberSchema,
  forgetSchema,
]);

export type ParsedMessage = z.infer<typeof parsedMessageSchema>;
