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
import { createDb } from "@/adapters/db/client";
import { createLlmAdapter } from "@/adapters/llm";
import { createWhatsAppChannel } from "@/adapters/messaging";
import { createLogger } from "@/lib/logger";
import { handleInbound, type InboundDeps } from "@/services/inbound";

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

  // Signature is valid. Process inbound; acknowledge Meta fast regardless so it
  // does not retry, and never surface a processing error to Meta.
  await handleVerifiedInbound(rawBody);

  return new Response(null, { status: 200 });
}

/**
 * Post-verification handoff (design §4): parse the payload, keep only messages
 * from the owner (R1.4), and run the inbound service per message. A thrown
 * error is logged, not surfaced to Meta (the POST already returns 200).
 */
async function handleVerifiedInbound(rawBody: string): Promise<void> {
  const e = env();
  const channel = createWhatsAppChannel({
    token: e.WHATSAPP_TOKEN,
    phoneNumberId: e.WHATSAPP_PHONE_NUMBER_ID,
  });

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    createLogger("in:parse").warn("inbound.bad_json");
    return;
  }

  const messages = channel.parseInbound(payload);
  const ownerDigits = e.OWNER_PHONE.replace(/[^\d]/g, "");

  for (const inbound of messages) {
    const logger = createLogger(`in:${inbound.waMessageId}`);
    // Meta sends the sender as digits with no leading '+'; compare on digits.
    if (inbound.from.replace(/[^\d]/g, "") !== ownerDigits) {
      logger.info("inbound.ignored_non_owner", { from: inbound.from });
      continue;
    }

    const conn = createDb(e.DATABASE_URL);
    const deps: InboundDeps = {
      db: conn.db,
      llm: createLlmAdapter({
        project: e.GOOGLE_VERTEX_PROJECT,
        location: e.GOOGLE_VERTEX_LOCATION,
        credentialsJson: e.GOOGLE_VERTEX_CREDENTIALS_JSON,
        model: e.GEMINI_MODEL,
      }),
      channel,
      logger,
      env: {
        ownerPhone: e.OWNER_PHONE,
        userTz: e.USER_TZ,
        defaultReminderTime: e.DEFAULT_REMINDER_TIME,
        dailyLlmCallCap: e.DAILY_LLM_CALL_CAP,
        maxTemplatesPerDay: e.MAX_TEMPLATES_PER_DAY,
      },
    };
    try {
      await handleInbound(deps, inbound, new Date());
    } catch (error) {
      logger.error("inbound.failed", {
        waMessageId: inbound.waMessageId,
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      await conn.close();
    }
  }
}
