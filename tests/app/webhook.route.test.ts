import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, it, expect } from "vitest";

import { resetEnvCache } from "../../src/lib/env";

/**
 * Route tests for the webhook edge (task 4.1). The handshake + raw-body HMAC
 * verification are exercised with crafted Requests; no real Meta call. The
 * route reads env via the validated module, so a full env is stubbed first.
 */

const VERIFY_TOKEN = "verify-token-xyz";
const APP_SECRET = "meta-app-secret";

const ENV: Record<string, string> = {
  OWNER_PHONE: "+919876543210",
  WHATSAPP_TOKEN: "token",
  WHATSAPP_PHONE_NUMBER_ID: "pnid",
  WHATSAPP_APP_SECRET: APP_SECRET,
  WHATSAPP_VERIFY_TOKEN: VERIFY_TOKEN,
  GOOGLE_VERTEX_PROJECT: "gcp-project",
  GOOGLE_VERTEX_LOCATION: "us-central1",
  GOOGLE_VERTEX_CREDENTIALS_JSON: Buffer.from('{"type":"service_account"}').toString("base64"),
  DATABASE_URL: "postgres://localhost/db",
  QSTASH_CURRENT_SIGNING_KEY: "cur",
  QSTASH_NEXT_SIGNING_KEY: "nxt",
  QSTASH_TOKEN: "qtoken",
  DAILY_LLM_CALL_CAP: "100",
};

function sign(body: string): string {
  return `sha256=${createHmac("sha256", APP_SECRET).update(body, "utf8").digest("hex")}`;
}

beforeEach(() => {
  for (const [k, v] of Object.entries(ENV)) {
    process.env[k] = v;
  }
  resetEnvCache();
});

afterEach(() => {
  for (const k of Object.keys(ENV)) {
    delete process.env[k];
  }
  resetEnvCache();
});

async function loadRoute() {
  return import("../../app/api/webhook/route");
}

describe("GET /api/webhook (handshake)", () => {
  it("returns the challenge for a correct verify token", async () => {
    const { GET } = await loadRoute();
    const url =
      "https://x/api/webhook?hub.mode=subscribe&hub.verify_token=" +
      VERIFY_TOKEN +
      "&hub.challenge=12345";
    const res = GET(new Request(url));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("12345");
  });

  it("returns 403 for a wrong verify token", async () => {
    const { GET } = await loadRoute();
    const url =
      "https://x/api/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=12345";
    const res = GET(new Request(url));
    expect(res.status).toBe(403);
  });
});

describe("POST /api/webhook (signature)", () => {
  const body = JSON.stringify({ object: "whatsapp_business_account", entry: [] });

  it("passes verification for a valid signature", async () => {
    const { POST } = await loadRoute();
    const res = await POST(
      new Request("https://x/api/webhook", {
        method: "POST",
        headers: { "x-hub-signature-256": sign(body) },
        body,
      }),
    );
    expect(res.status).toBe(200);
  });

  it("returns 401 for a tampered body", async () => {
    const { POST } = await loadRoute();
    const res = await POST(
      new Request("https://x/api/webhook", {
        method: "POST",
        headers: { "x-hub-signature-256": sign(body) },
        body: body + "tampered",
      }),
    );
    expect(res.status).toBe(401);
  });

  it("returns 401 when the signature header is missing", async () => {
    const { POST } = await loadRoute();
    const res = await POST(
      new Request("https://x/api/webhook", { method: "POST", body }),
    );
    expect(res.status).toBe(401);
  });
});
