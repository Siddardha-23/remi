# Tech — Remi

Fixed decisions. Verify SDK package names, API versions, free-tier limits, and
WhatsApp payload shapes against official docs before relying on any of them.

## Stack

| Concern    | Choice |
|------------|--------|
| Runtime    | Next.js (App Router, TypeScript **strict**) on **Vercel Hobby**. Route handlers only; **no UI** in the MVP. |
| Database   | **Postgres on Supabase** (free tier). **Drizzle ORM**. SQL migrations committed to the repo. |
| Scheduler  | **Upstash QStash** schedule → `POST /api/tick` every **5 minutes**. Not Vercel cron (Hobby cron is once/day, imprecise). |
| LLM        | **Google Gen AI SDK** (`@google/genai`) in **Vertex AI mode** (`vertexai: true`), Gemini models via a GCP project + service-account-key auth. (Owner's explicit choice over the Gemini Developer API key; see §6.) |
| Messaging  | **Meta WhatsApp Cloud API** directly (no Twilio/reseller), behind a `MessagingChannel` interface. |
| Tests      | **Vitest**. Core logic is pure functions with unit tests. |

## Verified facts and deviations from the original brief

> Verified against official docs / current sources at spec time. Re-verify
> before launch.

1. **Gemini model name — DEVIATION (resolved).** The brief named
   `gemini-2.5-flash-lite` as the default. That specific id has been **closed to
   new projects** on the Gemini API, so a brand-new API key may not be able to
   call it. Decision: **default `GEMINI_MODEL` to the Flash-Lite `-latest` alias
   (`gemini-flash-lite-latest`)**, which always resolves to the current cheapest
   Flash-Lite and sidesteps the dead-id problem; `GEMINI_MODEL` overrides it for
   a pinned id. `SETUP.md` tells the owner how to list the models their key can
   access if they want to pin one. The app fails fast with a clear message if
   the configured model is rejected by the API.

2. **SDK package — DEVIATION (naming only).** Use **`@google/genai`** (the
   unified Google Gen AI SDK), **not** the legacy `@google/generative-ai`. Call
   the **`ai.models.generateContent()`** API (legacy but fully supported and the
   right fit: we build context ourselves and want no server-side history). Do
   not use the newer `interactions` API — it keeps server-side state we don't
   want.

3. **QStash signature** — requests carry a JWT in the **`Upstash-Signature`**
   header. Verify with the `Receiver` helper using the **current** signing key,
   falling back to the **next** signing key. Both keys come from the Upstash
   dashboard.

4. **WhatsApp webhook signature** — Meta signs each POST as
   `X-Hub-Signature-256: sha256=<hex>`, an **HMAC-SHA256 over the RAW request
   body** keyed with the **Meta app secret**. Verify on the exact bytes received,
   before any JSON parsing, using a constant-time compare. The GET handshake
   (`hub.mode`, `hub.verify_token`, `hub.challenge`) is a separate check with a
   verify token you choose.

5. **WhatsApp India pricing (per-message billing since 1 Jul 2025)** — utility
   template ≈ **₹0.115 + 18% GST** per delivered message (inside or outside the
   24h window). Free-form/service replies are **free up to 1,000 per number per
   month**, then charged at the service rate. Re-verify the rate card before
   launch; prefer free-form, batch, and cap templates.

6. **Vertex AI instead of the Gemini Developer API key — DEVIATION (owner
   decision).** The owner explicitly chose to run the LLM through **Vertex AI**
   rather than a Gemini Developer API key. Same SDK (`@google/genai`), same
   `ai.models.generateContent()` JSON call, just constructed with
   `vertexai: true` + `project` + `location` instead of `apiKey`. Auth uses
   Application Default Credentials: the service-account key JSON is stored
   base64-encoded in `GOOGLE_VERTEX_CREDENTIALS_JSON`, decoded at startup, and
   handed to google-auth-library inline (`googleAuthOptions.credentials`) so no
   key file is needed on Vercel's read-only serverless filesystem.
   **Trade-off:** Vertex requires a **billing-enabled GCP project** and
   **service-account-key auth** (heavier setup than a single API key), in
   exchange for GCP-native billing/governance. `GEMINI_MODEL` is unchanged —
   Vertex accepts the same model ids/aliases, and `gemini-flash-lite-latest`
   still works.

## Structured output

One LLM call per inbound message. The model **extracts fields only** (title,
date phrase, time phrase, recurrence, category, intent). It does **not** resolve
timestamps and does **not** answer task/history questions from memory. Output is
JSON validated with **Zod**. On failure: retry once, then fall back to saving
raw text as an undated pending task.

## Time

- All timestamps stored in **UTC**. Resolution to/from local time uses the
  owner's timezone from `state` (default `USER_TZ`, `America/Phoenix`).
- Timezone, quiet hours, digest/review times are evaluated in local time by
  code, not the LLM.

## Idempotency and reliability

- Inbound messages are deduplicated on WhatsApp `wa_message_id` (UNIQUE).
- The tick is **idempotent**: a re-run or QStash retry never double-sends. Every
  send is recorded in `sends` before/at dispatch and checked before sending.
- Hard caps: `DAILY_LLM_CALL_CAP`, `MAX_TEMPLATES_PER_DAY`. When a cap is hit,
  notify the owner once and degrade gracefully.
- Structured logs for every inbound message, LLM result, DB action, and send.

## Environment variables

All secrets in env vars. `.env.example` lists every key; `SETUP.md` explains how
to obtain each. Non-exhaustive:

- `OWNER_PHONE` (E.164, `+91…`), `USER_TZ` (default `America/Phoenix`)
- `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET`,
  `WHATSAPP_VERIFY_TOKEN`
- `GOOGLE_VERTEX_PROJECT`, `GOOGLE_VERTEX_LOCATION`,
  `GOOGLE_VERTEX_CREDENTIALS_JSON` (base64 service-account key),
  `GEMINI_MODEL` (default `gemini-flash-lite-latest`)
- `DATABASE_URL` (Supabase)
- `QSTASH_CURRENT_SIGNING_KEY`, `QSTASH_NEXT_SIGNING_KEY`, `QSTASH_TOKEN`
- `DEFAULT_REMINDER_TIME` (default `09:00`), `DAILY_LLM_CALL_CAP`,
  `MAX_TEMPLATES_PER_DAY` (default `15`)

## Testing & local dev

- Vitest unit tests for all pure core logic: parse-result → DB actions,
  scheduling, nag policy, 24h-window/template decision, context assembly, RRULE
  next-occurrence.
- A **local simulator script** posts fake WhatsApp webhook payloads (correctly
  signed) to the local server so the full flow can be tested before any Meta
  setup. The tick can be invoked locally the same way.
