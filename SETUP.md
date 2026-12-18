# Remi — Setup

Step-by-step provisioning for the single-owner deployment. Each section is a
stub to be filled in during Phase 9; the environment keys each section provides
are listed in `.env.example`.

## 1. Meta WhatsApp Cloud API

_To be completed in Phase 9._

Provides: `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET`,
`WHATSAPP_VERIFY_TOKEN`.

## 2. Supabase (Postgres)

_To be completed in Phase 9._

Provides: `DATABASE_URL`.

## 3. Upstash QStash

_To be completed in Phase 9._

Provides: `QSTASH_CURRENT_SIGNING_KEY`, `QSTASH_NEXT_SIGNING_KEY`,
`QSTASH_TOKEN`, `QSTASH_URL`, and the 5-minute schedule → `POST /api/tick`.

`QSTASH_URL` is the public URL of the deployed `/api/tick` endpoint. The tick
route passes it to `Receiver.verify` as the expected subject (the url the JWT
was signed for), so a signature replayed against a different URL is rejected.
When `QSTASH_URL` is unset the route falls back to the incoming `request.url`.
Set `QSTASH_URL` in production: the `@upstash/qstash` type docs warn
`request.url` can differ from the real public URL behind a proxy or when the
server binds `0.0.0.0`, so the env value is the robust setting; the fallback is
for local/simulator runs.

## 4. Google Gemini

_To be completed in Phase 9._

Provides: `GEMINI_API_KEY`, `GEMINI_MODEL` (default `gemini-flash-lite-latest`).
To pin a model id your key can access, list available models and set
`GEMINI_MODEL`.

## 5. Vercel (deploy)

_To be completed in Phase 9._

Sets: `OWNER_PHONE`, `USER_TZ`, and all keys above as project environment
variables. Route handlers only; no UI.

## 6. Local simulator (pre-Meta testing)

`scripts/simulate.ts` posts correctly-signed fake WhatsApp webhook payloads and
QStash-signed ticks to a locally running server, so the full inbound/tick flow
is testable before any Meta or Upstash setup. It reads env from the same
validated module as the app and reuses the real signing code, so the live
routes verify exactly what it sends.

Start the dev server (with a dummy `WHATSAPP_TOKEN` so outbound sends fail
loudly while DB writes still happen), then run the simulator in another shell:

```powershell
npm run dev            # terminal 1
# terminal 2:
npm run simulate -- "pay rent tomorrow 6pm"        # send a text inbound
npm run simulate -- --button done --reply <wamid>  # send a button tap quoting a message
npm run simulate -- --tick                          # send a signed tick (server clock)
npm run simulate -- --tick --now 2025-01-16T01:00:00Z   # drive the clock for a tick
```

Flags: `--url <base>` overrides the server base URL (default
`http://localhost:3000`); `--reply <id>` sets the WhatsApp `context.id` the
message replies to; `--button <id>` sends a quick-reply button with that
payload; `--now <iso>` (tick only) is carried as `{ now }` in the tick body.
The tick posts to `QSTASH_URL` when set, else `<base>/api/tick`.
