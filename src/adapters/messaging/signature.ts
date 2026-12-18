/**
 * WhatsApp webhook signature verification (tech.md item 4, R1.1/R1.2).
 *
 * Meta signs each POST as `X-Hub-Signature-256: sha256=<hex>`, an HMAC-SHA256
 * over the RAW request body keyed with the Meta app secret. Verification MUST
 * run on the exact bytes received, BEFORE any JSON parsing, with a constant-
 * time compare. These are pure functions over the raw body + header so the
 * route handler stays thin and the security logic is unit-testable.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

const SIGNATURE_PREFIX = "sha256=";

/**
 * Compute the expected `X-Hub-Signature-256` value for a raw body. Returns the
 * full header value including the `sha256=` prefix.
 */
export function computeWhatsAppSignature(rawBody: string, appSecret: string): string {
  const hmac = createHmac("sha256", appSecret);
  hmac.update(rawBody, "utf8");
  return `${SIGNATURE_PREFIX}${hmac.digest("hex")}`;
}

/**
 * Constant-time check of a received signature header against the raw body.
 * Returns false (never throws) for a missing, malformed, or mismatched
 * signature so the caller can respond 401 uniformly.
 */
export function verifyWhatsAppSignature(
  rawBody: string,
  signatureHeader: string | null | undefined,
  appSecret: string,
): boolean {
  if (typeof signatureHeader !== "string" || !signatureHeader.startsWith(SIGNATURE_PREFIX)) {
    return false;
  }
  const expected = computeWhatsAppSignature(rawBody, appSecret);
  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(signatureHeader, "utf8");
  // timingSafeEqual requires equal lengths; unequal length => not a match.
  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, actualBuf);
}

/** Result of the GET verification handshake (R1.1). */
export type HandshakeResult =
  | { ok: true; challenge: string }
  | { ok: false };

/**
 * Validate the Meta GET handshake. When `hub.mode` is `subscribe` and
 * `hub.verify_token` equals the configured verify token, the handshake echoes
 * `hub.challenge`; otherwise it fails (the route responds 403).
 */
export function verifyHandshake(
  params: {
    mode: string | null;
    verifyToken: string | null;
    challenge: string | null;
  },
  expectedVerifyToken: string,
): HandshakeResult {
  if (params.verifyToken === null) {
    return { ok: false };
  }
  const expectedBuf = Buffer.from(expectedVerifyToken, "utf8");
  const actualBuf = Buffer.from(params.verifyToken, "utf8");
  // timingSafeEqual requires equal lengths; unequal length => not a match.
  const tokenMatches =
    expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf);
  if (params.mode === "subscribe" && tokenMatches && params.challenge !== null) {
    return { ok: true, challenge: params.challenge };
  }
  return { ok: false };
}
