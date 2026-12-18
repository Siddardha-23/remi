/**
 * LLM adapter (design §9, R2.2, R9.2). A thin wrapper over the unified Google
 * Gen AI SDK (`@google/genai`) that makes exactly ONE `generateContent` call in
 * JSON response mode and hands the raw text back to the caller.
 *
 * Deliberately thin: it holds no business logic and no retry policy. The
 * retry-once-then-fallback behaviour (R9.2) lives in the service layer (Phase
 * 5); this adapter performs a single attempt and surfaces errors so the service
 * can decide what to do. A model the API rejects fails fast with a clear,
 * wrapped error (the deviation in tech.md §1).
 */

import { GoogleGenAI } from "@google/genai";

/** JSON Schema object describing the shape the model must return. */
export type ResponseSchema = Record<string, unknown>;

/** Thrown when the configured model is rejected or the SDK call fails. */
export class LlmError extends Error {
  /** True when the failure looks like a rejected/unknown model id (fail-fast). */
  readonly modelRejected: boolean;

  constructor(message: string, modelRejected: boolean, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "LlmError";
    this.modelRejected = modelRejected;
  }
}

/** The narrow surface of the SDK this adapter depends on (keeps tests simple). */
export interface GenerateContentClient {
  models: {
    generateContent(params: {
      model: string;
      contents: string;
      config?: {
        responseMimeType?: string;
        responseSchema?: ResponseSchema;
      };
    }): Promise<{ text?: string | undefined }>;
  };
}

export interface LlmAdapter {
  /**
   * One LLM call. Returns the model's raw JSON text (unparsed — the caller
   * validates it with Zod). Throws {@link LlmError} on any SDK failure.
   */
  generateJson(contents: string, responseSchema: ResponseSchema): Promise<string>;
}

export interface LlmAdapterOptions {
  apiKey: string;
  model: string;
  /** Injectable client for tests; defaults to a real `GoogleGenAI`. */
  client?: GenerateContentClient;
}

/**
 * Read a numeric HTTP status off an SDK error when present. `@google/genai`
 * exports `ApiError extends Error { status: number }` and
 * `APIError { status: number; statusCode: number }`; this pulls whichever is a
 * finite number so rejection is decided on the status code, not a string match.
 */
function errorStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const record = error as Record<string, unknown>;
  for (const key of ["status", "statusCode"] as const) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

/** HTTP statuses that mean the configured model id was rejected (fail-fast). */
const MODEL_REJECTED_STATUSES = new Set([400, 403, 404]);

/**
 * Decide whether an SDK error means the model id was rejected. Prefer a numeric
 * status/statusCode on the error (400/403/404 => rejected); only when no status
 * is available fall back to the message heuristic.
 */
function isModelRejected(error: unknown): boolean {
  const status = errorStatus(error);
  if (status !== undefined) {
    return MODEL_REJECTED_STATUSES.has(status);
  }
  return looksLikeModelRejection(error);
}

/** Heuristic: does this SDK error indicate the model id was rejected? */
function looksLikeModelRejection(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();
  return (
    lower.includes("model") &&
    (lower.includes("not found") ||
      lower.includes("not supported") ||
      lower.includes("does not exist") ||
      lower.includes("permission") ||
      lower.includes("invalid") ||
      lower.includes("404"))
  );
}

/**
 * Build the LLM adapter. Creates a `GoogleGenAI` client from the API key unless
 * one is injected (tests inject a mock so no real network call happens).
 */
export function createLlmAdapter(options: LlmAdapterOptions): LlmAdapter {
  const client: GenerateContentClient =
    options.client ?? new GoogleGenAI({ apiKey: options.apiKey });
  const model = options.model;

  return {
    async generateJson(contents, responseSchema) {
      let response: { text?: string | undefined };
      try {
        response = await client.models.generateContent({
          model,
          contents,
          config: {
            responseMimeType: "application/json",
            responseSchema,
          },
        });
      } catch (error) {
        const rejected = isModelRejected(error);
        const detail = error instanceof Error ? error.message : String(error);
        throw new LlmError(
          rejected
            ? `Gemini rejected model "${model}": ${detail}`
            : `Gemini generateContent failed: ${detail}`,
          rejected,
          { cause: error },
        );
      }

      const text = response.text;
      if (text === undefined || text.length === 0) {
        throw new LlmError(
          `Gemini returned an empty response for model "${model}"`,
          false,
        );
      }
      return text;
    },
  };
}
