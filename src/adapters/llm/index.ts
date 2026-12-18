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
 *
 * Auth: the SDK runs in Vertex mode (`vertexai: true` + project + location).
 * Credentials come from a base64-encoded service-account key JSON, decoded here
 * and handed to google-auth-library inline via `googleAuthOptions.credentials`
 * — no key file on disk, which suits Vercel's read-only serverless filesystem
 * (see NOTES.md / SETUP.md).
 */

import { GoogleGenAI } from "@google/genai";

/** JSON Schema object describing the shape the model must return. */
export type ResponseSchema = Record<string, unknown>;

/**
 * The subset of a GCP service-account key JSON that google-auth-library's
 * inline `credentials` option (a `JWTInput`) reads. Declared locally so the
 * adapter does not import types from the transitive google-auth-library.
 */
export interface ServiceAccountCredentials {
  type?: string;
  project_id?: string;
  private_key_id?: string;
  private_key?: string;
  client_email?: string;
  client_id?: string;
  universe_domain?: string;
}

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
  /** GCP project id for Vertex AI (`GOOGLE_VERTEX_PROJECT`). */
  project: string;
  /** Vertex AI region, e.g. `us-central1` (`GOOGLE_VERTEX_LOCATION`). */
  location: string;
  /**
   * Base64-encoded service-account key JSON (`GOOGLE_VERTEX_CREDENTIALS_JSON`).
   * Decoded and parsed here into inline ADC credentials for the auth client.
   */
  credentialsJson: string;
  model: string;
  /** Injectable client for tests; defaults to a real `GoogleGenAI`. */
  client?: GenerateContentClient;
}

/**
 * Decode the base64 service-account key into the credentials object
 * google-auth-library accepts inline. The env module already validates that the
 * value base64-decodes to JSON (fail-fast at startup), so this only reconstructs
 * it; a failure here is still wrapped as a clear error.
 */
function parseServiceAccountCredentials(credentialsJson: string): ServiceAccountCredentials {
  let decoded: string;
  try {
    decoded = Buffer.from(credentialsJson, "base64").toString("utf8");
  } catch (error) {
    throw new LlmError(
      `Failed to base64-decode GOOGLE_VERTEX_CREDENTIALS_JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
      false,
      { cause: error },
    );
  }
  try {
    return JSON.parse(decoded) as ServiceAccountCredentials;
  } catch (error) {
    throw new LlmError(
      `GOOGLE_VERTEX_CREDENTIALS_JSON is not valid JSON after base64 decode: ${
        error instanceof Error ? error.message : String(error)
      }`,
      false,
      { cause: error },
    );
  }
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
 * Build the LLM adapter. Creates a `GoogleGenAI` client in Vertex mode unless
 * one is injected (tests inject a mock so no real GCP/network call happens).
 */
export function createLlmAdapter(options: LlmAdapterOptions): LlmAdapter {
  const client: GenerateContentClient =
    options.client ??
    new GoogleGenAI({
      vertexai: true,
      project: options.project,
      location: options.location,
      googleAuthOptions: {
        credentials: parseServiceAccountCredentials(options.credentialsJson),
      },
    });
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
            ? `Vertex AI rejected model "${model}": ${detail}`
            : `Vertex AI generateContent failed: ${detail}`,
          rejected,
          { cause: error },
        );
      }

      const text = response.text;
      if (text === undefined || text.length === 0) {
        throw new LlmError(
          `Vertex AI returned an empty response for model "${model}"`,
          false,
        );
      }
      return text;
    },
  };
}
