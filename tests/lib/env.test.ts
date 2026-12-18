import { describe, it, expect } from "vitest";
import { parseEnv, EnvValidationError } from "../../src/lib/env";

function fullEnv(): Record<string, string> {
  return {
    OWNER_PHONE: "+919999999999",
    WHATSAPP_TOKEN: "wa-token",
    WHATSAPP_PHONE_NUMBER_ID: "1234567890",
    WHATSAPP_APP_SECRET: "app-secret",
    WHATSAPP_VERIFY_TOKEN: "verify-token",
    GOOGLE_VERTEX_PROJECT: "my-gcp-project",
    GOOGLE_VERTEX_LOCATION: "us-central1",
    GOOGLE_VERTEX_CREDENTIALS_JSON: Buffer.from(
      JSON.stringify({ type: "service_account", client_email: "x@y.iam.gserviceaccount.com" }),
    ).toString("base64"),
    DATABASE_URL: "postgres://localhost:5432/remi",
    QSTASH_CURRENT_SIGNING_KEY: "sig-current",
    QSTASH_NEXT_SIGNING_KEY: "sig-next",
    QSTASH_TOKEN: "qstash-token",
    DAILY_LLM_CALL_CAP: "500",
  };
}

describe("parseEnv", () => {
  it("parses a valid env and applies defaults", () => {
    const env = parseEnv(fullEnv());
    expect(env.OWNER_PHONE).toBe("+919999999999");
    expect(env.USER_TZ).toBe("America/Phoenix");
    expect(env.GEMINI_MODEL).toBe("gemini-flash-lite-latest");
    expect(env.DEFAULT_REMINDER_TIME).toBe("09:00");
    expect(env.MAX_TEMPLATES_PER_DAY).toBe(15);
    expect(env.DAILY_LLM_CALL_CAP).toBe(500);
  });

  it("coerces numeric caps to integers", () => {
    const env = parseEnv({ ...fullEnv(), MAX_TEMPLATES_PER_DAY: "20" });
    expect(env.MAX_TEMPLATES_PER_DAY).toBe(20);
    expect(typeof env.MAX_TEMPLATES_PER_DAY).toBe("number");
  });

  it("throws the named error listing a missing required key", () => {
    const source = fullEnv();
    delete source.GOOGLE_VERTEX_PROJECT;
    try {
      parseEnv(source);
      expect.unreachable("parseEnv should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(EnvValidationError);
      const e = err as EnvValidationError;
      expect(e.name).toBe("EnvValidationError");
      expect(e.missingKeys).toContain("GOOGLE_VERTEX_PROJECT");
      expect(e.message).toContain("GOOGLE_VERTEX_PROJECT");
    }
  });

  it("rejects credentials that are not base64-encoded JSON", () => {
    const source = { ...fullEnv(), GOOGLE_VERTEX_CREDENTIALS_JSON: "!!!not-valid!!!" };
    try {
      parseEnv(source);
      expect.unreachable("parseEnv should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(EnvValidationError);
      expect((err as EnvValidationError).missingKeys).toContain(
        "GOOGLE_VERTEX_CREDENTIALS_JSON",
      );
    }
  });

  it("treats an empty required string as missing", () => {
    const source = { ...fullEnv(), OWNER_PHONE: "" };
    expect(() => parseEnv(source)).toThrowError(EnvValidationError);
  });
});
