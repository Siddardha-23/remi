import { createHmac } from "node:crypto";
import { describe, it, expect } from "vitest";

import {
  computeWhatsAppSignature,
  verifyHandshake,
  verifyWhatsAppSignature,
} from "../../../src/adapters/messaging/signature";

/**
 * Pure unit tests for the webhook signature + handshake helpers (task 4.1,
 * R1.1/R1.2). No route, no network.
 */

const SECRET = "app-secret-123";
const BODY = '{"object":"whatsapp_business_account","entry":[]}';

function sign(body: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;
}

describe("verifyWhatsAppSignature", () => {
  it("accepts a correct HMAC-SHA256 over the raw body", () => {
    expect(verifyWhatsAppSignature(BODY, sign(BODY, SECRET), SECRET)).toBe(true);
  });

  it("rejects a tampered body", () => {
    const sig = sign(BODY, SECRET);
    expect(verifyWhatsAppSignature(BODY + " ", sig, SECRET)).toBe(false);
  });

  it("rejects a signature made with the wrong secret", () => {
    expect(verifyWhatsAppSignature(BODY, sign(BODY, "other"), SECRET)).toBe(false);
  });

  it("rejects a missing or malformed header", () => {
    expect(verifyWhatsAppSignature(BODY, null, SECRET)).toBe(false);
    expect(verifyWhatsAppSignature(BODY, undefined, SECRET)).toBe(false);
    expect(verifyWhatsAppSignature(BODY, "deadbeef", SECRET)).toBe(false);
    expect(verifyWhatsAppSignature(BODY, "sha256=", SECRET)).toBe(false);
  });

  it("computeWhatsAppSignature matches a hand-computed HMAC", () => {
    expect(computeWhatsAppSignature(BODY, SECRET)).toBe(sign(BODY, SECRET));
  });
});

describe("verifyHandshake", () => {
  it("echoes the challenge on a correct subscribe handshake", () => {
    const r = verifyHandshake(
      { mode: "subscribe", verifyToken: "vt", challenge: "CHAL" },
      "vt",
    );
    expect(r).toEqual({ ok: true, challenge: "CHAL" });
  });

  it("fails on a wrong verify token", () => {
    const r = verifyHandshake(
      { mode: "subscribe", verifyToken: "wrong", challenge: "CHAL" },
      "vt",
    );
    expect(r.ok).toBe(false);
  });

  it("fails on a non-subscribe mode or missing challenge", () => {
    expect(verifyHandshake({ mode: "unsubscribe", verifyToken: "vt", challenge: "C" }, "vt").ok).toBe(false);
    expect(verifyHandshake({ mode: "subscribe", verifyToken: "vt", challenge: null }, "vt").ok).toBe(false);
  });
});
