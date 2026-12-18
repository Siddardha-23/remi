/**
 * WhatsApp webhook edge (design §4, task 4.1, R1.1/R1.2).
 *
 * GET  — Meta verification handshake: echo `hub.challenge` when the mode is
 *        `subscribe` and `hub.verify_token` matches WHATSAPP_VERIFY_TOKEN;
 *        otherwise 403.
 * POST — verify `X-Hub-Signature-256` as an HMAC-SHA256 over the RAW request
 *        body keyed with WHATSAPP_APP_SECRET, computed on the exact received
 *        bytes BEFORE any JSON parsing, with a constant-time compare. A bad or
 *        missing signature is 401.
 *
 * This phase wires signature verification + the handshake ONLY. The hand-off to
 * the Phase-5 inbound service is stubbed behind a clearly-named seam
 * (`handleVerifiedInbound`) and is NOT called yet.
 */

import { env } from "@/lib/env";
import {
  verifyHandshake,
  verifyWhatsAppSignature,
} from "@/adapters/messaging/signature";

// Signature verification needs the exact raw bytes, so run on the Node.js
// runtime and never cache.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request): Response {
  const url = new URL(request.url);
  const result = verifyHandshake(
    {
      mode: url.searchParams.get("hub.mode"),
      verifyToken: url.searchParams.get("hub.verify_token"),
      challenge: url.searchParams.get("hub.challenge"),
    },
    env().WHATSAPP_VERIFY_TOKEN,
  );
  if (!result.ok) {
    return new Response("Forbidden", { status: 403 });
  }
  return new Response(result.challenge, {
    status: 200,
    headers: { "Content-Type": "text/plain" },
  });
}

export async function POST(request: Request): Promise<Response> {
  // Read the RAW body first; signature is computed on these exact bytes before
  // any JSON parsing (tech.md item 4).
  const rawBody = await request.text();
  const signature = request.headers.get("x-hub-signature-256");

  if (!verifyWhatsAppSignature(rawBody, signature, env().WHATSAPP_APP_SECRET)) {
    return new Response("Invalid signature", { status: 401 });
  }

  // SEAM (Phase 5): the signature is valid. Parsing, owner check, dedupe, and
  // the inbound service handoff land here. Until then we acknowledge fast so
  // Meta does not retry, and leave the handoff explicitly unimplemented.
  await handleVerifiedInbound(rawBody);

  return new Response(null, { status: 200 });
}

/**
 * Post-verification seam filled in Phase 5 (`services/inbound`). For now it is a
 * no-op: the route's responsibility in this phase is signature verification and
 * the handshake only.
 */
async function handleVerifiedInbound(_rawBody: string): Promise<void> {
  // TODO(phase-5): parseInbound → owner check → dedupe-insert → waitUntil(handleInbound)
}
