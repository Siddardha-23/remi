/**
 * QStash tick edge (design §6, task 4.2, R1.6).
 *
 * QStash signs each scheduled POST with a JWT in the `Upstash-Signature`
 * header. Verify it with the `@upstash/qstash` `Receiver`, which tries the
 * current signing key and falls back to the next one (tech.md item 3). A
 * missing/garbage/invalid signature is 401.
 *
 * This phase verifies ONLY. The hand-off to the Phase-6 tick service is stubbed
 * behind a clearly-named seam (`runVerifiedTick`) and is NOT called yet.
 */

import { Receiver } from "@upstash/qstash";
import { env } from "@/lib/env";
import { createDb } from "@/adapters/db/client";
import { createWhatsAppChannel } from "@/adapters/messaging";
import { createLogger } from "@/lib/logger";
import { runTick, type TickDeps } from "@/services/tick";

// Signature verification is over the raw body; run on Node.js, never cache.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Build a Receiver from the configured signing keys. Separated for tests. */
export function createReceiver(): Receiver {
  const e = env();
  return new Receiver({
    currentSigningKey: e.QSTASH_CURRENT_SIGNING_KEY,
    nextSigningKey: e.QSTASH_NEXT_SIGNING_KEY,
  });
}

export async function POST(request: Request): Promise<Response> {
  const rawBody = await request.text();
  const signature = request.headers.get("upstash-signature");

  if (signature === null) {
    return new Response("Missing signature", { status: 401 });
  }

  // Receiver.verify resolves to true or throws; current key then next key. The
  // url enforces the vendor subject/URL check — QSTASH_URL when set, else the
  // incoming request URL (which can differ behind a proxy; see FIX-1 notes).
  let valid = false;
  try {
    valid = await createReceiver().verify({
      signature,
      body: rawBody,
      url: env().QSTASH_URL ?? request.url,
    });
  } catch {
    valid = false;
  }
  if (!valid) {
    return new Response("Invalid signature", { status: 401 });
  }

  // SEAM (Phase 6): signature valid. The tick service (`services/tick`) —
  // select due reminders/nags, batch, digest/review gates, idempotent sends —
  // is wired here later. Verification is this phase's only job.
  await runVerifiedTick();

  return new Response(null, { status: 200 });
}

/**
 * Post-verification handoff (design §6): construct the tick deps and run one
 * tick. A thrown error is logged, not surfaced — the POST already returns 200
 * (signature verification is this edge's only gating job; FEAT-001).
 */
async function runVerifiedTick(): Promise<void> {
  const e = env();
  const logger = createLogger(`tick:${new Date().toISOString().slice(0, 16)}`);
  const conn = createDb(e.DATABASE_URL);
  const deps: TickDeps = {
    db: conn.db,
    channel: createWhatsAppChannel({
      token: e.WHATSAPP_TOKEN,
      phoneNumberId: e.WHATSAPP_PHONE_NUMBER_ID,
    }),
    logger,
    env: {
      ownerPhone: e.OWNER_PHONE,
      userTz: e.USER_TZ,
      maxTemplatesPerDay: e.MAX_TEMPLATES_PER_DAY,
    },
  };
  try {
    await runTick(deps, new Date());
  } catch (error) {
    logger.error("tick.failed", {
      message: error instanceof Error ? error.message : String(error),
    });
  } finally {
    await conn.close();
  }
}
