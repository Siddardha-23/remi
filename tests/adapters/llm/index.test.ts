import { describe, it, expect, vi } from "vitest";

import {
  createLlmAdapter,
  LlmError,
  type GenerateContentClient,
} from "../../../src/adapters/llm/index";

/**
 * Unit tests for the LLM adapter with the @google/genai SDK mocked — no real
 * network, no real Vertex AI / GCP call (task 3.1). Asserts: the one call is
 * made in JSON mode with the env model, parsed JSON text is returned, and a
 * rejected model surfaces a clear fail-fast error. The SDK client is injected,
 * so no real credentials are needed.
 */

const SCHEMA = { type: "object", properties: { intent: { type: "string" } } };

/** A placeholder base64 service-account JSON — never a real credential. */
const CREDENTIALS_JSON = Buffer.from(
  JSON.stringify({ type: "service_account", client_email: "x@y.iam.gserviceaccount.com" }),
).toString("base64");

/** Common Vertex-mode options sans the injected client. */
const VERTEX_OPTS = {
  project: "test-project",
  location: "us-central1",
  credentialsJson: CREDENTIALS_JSON,
};

function mockClient(
  generateContent: GenerateContentClient["models"]["generateContent"],
): GenerateContentClient {
  return { models: { generateContent } };
}

describe("createLlmAdapter.generateJson", () => {
  it("makes one generateContent call in JSON mode with the configured model", async () => {
    const generateContent = vi.fn().mockResolvedValue({ text: '{"intent":"query"}' });
    const adapter = createLlmAdapter({
      ...VERTEX_OPTS,
      model: "gemini-flash-lite-latest",
      client: mockClient(generateContent),
    });

    const result = await adapter.generateJson("prompt text", SCHEMA);

    expect(result).toBe('{"intent":"query"}');
    expect(generateContent).toHaveBeenCalledTimes(1);
    expect(generateContent).toHaveBeenCalledWith({
      model: "gemini-flash-lite-latest",
      contents: "prompt text",
      config: {
        responseMimeType: "application/json",
        responseSchema: SCHEMA,
      },
    });
  });

  it("returns the raw JSON text unparsed (caller validates with Zod)", async () => {
    const adapter = createLlmAdapter({
      ...VERTEX_OPTS,
      model: "m",
      client: mockClient(vi.fn().mockResolvedValue({ text: "not valid json" })),
    });
    await expect(adapter.generateJson("p", SCHEMA)).resolves.toBe("not valid json");
  });

  it("surfaces a rejected model as a clear fail-fast LlmError", async () => {
    const adapter = createLlmAdapter({
      ...VERTEX_OPTS,
      model: "gemini-2.5-flash-lite",
      client: mockClient(
        vi.fn().mockRejectedValue(new Error("models/gemini-2.5-flash-lite is not found")),
      ),
    });

    const error = await adapter.generateJson("p", SCHEMA).catch((e) => e);
    expect(error).toBeInstanceOf(LlmError);
    expect((error as LlmError).modelRejected).toBe(true);
    expect((error as LlmError).message).toContain("gemini-2.5-flash-lite");
  });

  it("treats a 404-status error as a rejected model even without heuristic words", async () => {
    const rejection = Object.assign(new Error("request failed"), { status: 404 });
    const adapter = createLlmAdapter({
      ...VERTEX_OPTS,
      model: "gemini-flash-lite-latest",
      client: mockClient(vi.fn().mockRejectedValue(rejection)),
    });

    const error = await adapter.generateJson("p", SCHEMA).catch((e) => e);
    expect(error).toBeInstanceOf(LlmError);
    expect((error as LlmError).modelRejected).toBe(true);
    expect((error as LlmError).message).toContain("gemini-flash-lite-latest");
  });

  it("treats a 500-status error as a non-rejection failure", async () => {
    const failure = Object.assign(new Error("internal error"), { status: 500 });
    const adapter = createLlmAdapter({
      ...VERTEX_OPTS,
      model: "m",
      client: mockClient(vi.fn().mockRejectedValue(failure)),
    });

    const error = await adapter.generateJson("p", SCHEMA).catch((e) => e);
    expect(error).toBeInstanceOf(LlmError);
    expect((error as LlmError).modelRejected).toBe(false);
  });

  it("wraps a non-model SDK failure as a non-rejection LlmError", async () => {
    const adapter = createLlmAdapter({
      ...VERTEX_OPTS,
      model: "m",
      client: mockClient(vi.fn().mockRejectedValue(new Error("network timeout"))),
    });
    const error = await adapter.generateJson("p", SCHEMA).catch((e) => e);
    expect(error).toBeInstanceOf(LlmError);
    expect((error as LlmError).modelRejected).toBe(false);
  });

  it("treats an empty response as an error", async () => {
    const adapter = createLlmAdapter({
      ...VERTEX_OPTS,
      model: "m",
      client: mockClient(vi.fn().mockResolvedValue({ text: undefined })),
    });
    await expect(adapter.generateJson("p", SCHEMA)).rejects.toBeInstanceOf(LlmError);
  });

  it("builds the real Vertex client with inline credentials when none is injected", () => {
    // No injected client => the adapter constructs GoogleGenAI in Vertex mode.
    // Constructing it only parses credentials and stores config (no network),
    // so this proves the base64 service-account JSON decodes without a real GCP
    // call. A broken base64/JSON would throw an LlmError here.
    expect(() =>
      createLlmAdapter({ ...VERTEX_OPTS, model: "gemini-flash-lite-latest" }),
    ).not.toThrow();
  });

  it("fails fast with LlmError when credentials are not valid base64 JSON", () => {
    expect(() =>
      createLlmAdapter({
        ...VERTEX_OPTS,
        credentialsJson: "!!!not-base64-json!!!",
        model: "m",
      }),
    ).toThrow(LlmError);
  });
});
