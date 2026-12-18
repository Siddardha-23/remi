/**
 * Local signed simulator (tasks.md 7.1). Posts correctly-signed fake WhatsApp
 * webhook payloads and QStash-signed ticks to a running local server so the
 * full inbound/tick flow is testable BEFORE any Meta/Upstash setup. It reuses
 * the real signing code (src/adapters/messaging/signature.ts) so the actual
 * route handlers verify what this sends.
 *
 * Run it against `npm run dev` (http://localhost:3000) with outbound mocked
 * (e.g. a dummy WHATSAPP_TOKEN so sends fail loudly but the DB writes happen).
 *
 * Usage (via `npm run simulate --`, which runs this with tsx):
 *
 *   npm run simulate -- "pay rent tomorrow 6pm"
 *       Send a plain text inbound.
 *
 *   npm run simulate -- --button done --reply <wamid>
 *       Send a quick-reply button tap (button payload `done`) quoting the
 *       message id <wamid>.
 *
 *   npm run simulate -- --tick [--now <iso>]
 *       Send a QStash-signed tick. `--now <iso>` drives the clock by carrying
 *       an injectable `now` in the tick body (the route may use it in tests).
 *
 * Flags:
 *   --url <base>   Override the server base URL (default http://localhost:3000).
 *   --reply <id>   A WhatsApp context.id (the message this one replies to).
 *   --button <id>  Send an interactive button_reply with this payload.
 *   --now <iso>    Tick only: ISO instant carried as `{ now }` in the body.
 *
 * No new dependency is added: the QStash JWT is signed with node:crypto HMAC
 * (HS256), matching what the tick route's Receiver verifies.
 */

import { createHmac, randomUUID, subtle } from "node:crypto";

import { parseEnv } from "../src/lib/env";
import { computeWhatsAppSignature } from "../src/adapters/messaging/signature";

interface Args {
  text?: string;
  button?: string;
  reply?: string;
  tick: boolean;
  now?: string;
  url: string;
}

/** Parse argv into a small, explicit shape. The first non-flag is the text. */
function parseArgs(argv: string[]): Args {
  const args: Args = { tick: false, url: "http://localhost:3000" };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--tick") {
      args.tick = true;
    } else if (a === "--button") {
      args.button = argv[++i];
    } else if (a === "--reply") {
      args.reply = argv[++i];
    } else if (a === "--now") {
      args.now = argv[++i];
    } else if (a === "--url") {
      args.url = argv[++i] ?? args.url;
    } else if (a !== undefined && !a.startsWith("--") && args.text === undefined) {
      args.text = a;
    }
  }
  return args;
}

/** base64url without padding, matching the JWT spec. */
function base64url(input: Buffer): string {
  return input
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** base64url-encoded SHA-256 of the body, the QStash JWT `body` claim. */
async function bodyHash(body: string): Promise<string> {
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(body));
  return base64url(Buffer.from(new Uint8Array(digest)));
}

/**
 * Sign a QStash-shaped JWT with HS256 using node:crypto (no `jose` runtime
 * dep). Mirrors tests/app/tick.route.test.ts: issuer "Upstash", subject = the
 * tick URL, a base64url SHA-256 `body` claim, plus iat/nbf/exp/jti.
 */
async function qstashJwt(body: string, key: string, subject: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const claims = {
    iss: "Upstash",
    sub: subject,
    iat: now,
    nbf: now - 5,
    exp: now + 300,
    jti: randomUUID(),
    body: await bodyHash(body),
  };
  const payload = base64url(Buffer.from(JSON.stringify(claims)));
  const signingInput = `${header}.${payload}`;
  const signature = base64url(
    createHmac("sha256", key).update(signingInput).digest(),
  );
  return `${signingInput}.${signature}`;
}

/** Build a WhatsApp webhook payload shaped like parseInboundPayload expects. */
function buildInboundPayload(
  args: Args,
  from: string,
): { payload: unknown; waMessageId: string } {
  const waMessageId = `wamid.sim-${randomUUID()}`;
  const timestamp = String(Math.floor(Date.now() / 1000));

  const message: Record<string, unknown> = {
    id: waMessageId,
    from,
    timestamp,
  };
  if (args.reply !== undefined) {
    message.context = { id: args.reply };
  }
  if (args.button !== undefined) {
    message.type = "interactive";
    message.interactive = {
      type: "button_reply",
      button_reply: { id: args.button, title: args.button },
    };
  } else {
    message.type = "text";
    message.text = { body: args.text ?? "" };
  }

  const payload = {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "sim-entry",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { phone_number_id: "sim-pnid" },
              messages: [message],
            },
          },
        ],
      },
    ],
  };
  return { payload, waMessageId };
}

async function postWebhook(args: Args): Promise<void> {
  const env = parseEnv(process.env);
  // Meta sends the sender as digits with no leading '+'.
  const from = env.OWNER_PHONE.replace(/[^\d]/g, "");
  const { payload, waMessageId } = buildInboundPayload(args, from);
  const rawBody = JSON.stringify(payload);
  const signature = computeWhatsAppSignature(rawBody, env.WHATSAPP_APP_SECRET);

  const target = `${args.url}/api/webhook`;
  console.log(`→ POST ${target}  (waMessageId=${waMessageId})`);
  const res = await fetch(target, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-hub-signature-256": signature,
    },
    body: rawBody,
  });
  const text = await res.text();
  console.log(`← ${res.status} ${res.statusText}`);
  if (text.length > 0) {
    console.log(text);
  }
}

async function postTick(args: Args): Promise<void> {
  const env = parseEnv(process.env);
  const target = env.QSTASH_URL ?? `${args.url}/api/tick`;
  const body = JSON.stringify(args.now !== undefined ? { now: args.now } : { tick: true });
  const jwt = await qstashJwt(body, env.QSTASH_CURRENT_SIGNING_KEY, target);

  console.log(`→ POST ${target}  (now=${args.now ?? "server clock"})`);
  const res = await fetch(target, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "upstash-signature": jwt,
    },
    body,
  });
  const text = await res.text();
  console.log(`← ${res.status} ${res.statusText}`);
  if (text.length > 0) {
    console.log(text);
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.tick) {
    await postTick(args);
    return;
  }
  if (args.button === undefined && (args.text === undefined || args.text.trim() === "")) {
    console.error(
      'Usage: npm run simulate -- "<text>" | --button <id> [--reply <wamid>] | --tick [--now <iso>]',
    );
    process.exitCode = 1;
    return;
  }
  await postWebhook(args);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
