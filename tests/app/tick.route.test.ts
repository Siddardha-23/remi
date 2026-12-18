import { subtle } from "node:crypto";
import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { SignJWT, base64url } from "jose";

import { resetEnvCache } from "../../src/lib/env";

/**
 * Route tests for the tick edge (task 4.2, R1.6). A JWT signed with the current
 * signing key — matching what QStash produces (issuer "Upstash", a base64url
 * SHA-256 `body` claim) — passes; an unsigned/garbage request 401s. No real
 * Upstash call.
 */

const CURRENT_KEY = "sig_current_key_abcdef";
const NEXT_KEY = "sig_next_key_ghijkl";

const ENV: Record<string, string> = {
  OWNER_PHONE: "+919876543210",
  WHATSAPP_TOKEN: "token",
  WHATSAPP_PHONE_NUMBER_ID: "pnid",
  WHATSAPP_APP_SECRET: "secret",
  WHATSAPP_VERIFY_TOKEN: "vt",
  GOOGLE_VERTEX_PROJECT: "gcp-project",
  GOOGLE_VERTEX_LOCATION: "us-central1",
  GOOGLE_VERTEX_CREDENTIALS_JSON: Buffer.from('{"type":"service_account"}').toString("base64"),
  DATABASE_URL: "postgres://localhost/db",
  QSTASH_CURRENT_SIGNING_KEY: CURRENT_KEY,
  QSTASH_NEXT_SIGNING_KEY: NEXT_KEY,
  QSTASH_TOKEN: "qtoken",
  DAILY_LLM_CALL_CAP: "100",
};

async function bodyHash(body: string): Promise<string> {
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(body));
  return base64url.encode(new Uint8Array(digest));
}

/** Build a JWT the Upstash Receiver accepts, signed with the given key. */
async function qstashJwt(body: string, key: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ body: await bodyHash(body) })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer("Upstash")
    .setSubject("https://x/api/tick")
    .setIssuedAt(now)
    .setNotBefore(now - 5)
    .setExpirationTime(now + 300)
    .setJti(`jti-${now}`)
    .sign(new TextEncoder().encode(key));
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
  return import("../../app/api/tick/route");
}

describe("POST /api/tick (QStash verification)", () => {
  const body = JSON.stringify({ tick: true });

  it("passes for a request signed with the current key", async () => {
    const { POST } = await loadRoute();
    const res = await POST(
      new Request("https://x/api/tick", {
        method: "POST",
        headers: { "upstash-signature": await qstashJwt(body, CURRENT_KEY) },
        body,
      }),
    );
    expect(res.status).toBe(200);
  });

  it("passes for a request signed with the next (fallback) key", async () => {
    const { POST } = await loadRoute();
    const res = await POST(
      new Request("https://x/api/tick", {
        method: "POST",
        headers: { "upstash-signature": await qstashJwt(body, NEXT_KEY) },
        body,
      }),
    );
    expect(res.status).toBe(200);
  });

  it("returns 401 for a missing signature", async () => {
    const { POST } = await loadRoute();
    const res = await POST(new Request("https://x/api/tick", { method: "POST", body }));
    expect(res.status).toBe(401);
  });

  it("returns 401 for a garbage signature", async () => {
    const { POST } = await loadRoute();
    const res = await POST(
      new Request("https://x/api/tick", {
        method: "POST",
        headers: { "upstash-signature": "not-a-jwt" },
        body,
      }),
    );
    expect(res.status).toBe(401);
  });

  it("returns 401 for a signature made with an unknown key", async () => {
    const { POST } = await loadRoute();
    const res = await POST(
      new Request("https://x/api/tick", {
        method: "POST",
        headers: { "upstash-signature": await qstashJwt(body, "attacker-key") },
        body,
      }),
    );
    expect(res.status).toBe(401);
  });
});
