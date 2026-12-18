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
`QSTASH_TOKEN`, and the 5-minute schedule → `POST /api/tick`.

## 4. Google Gemini

_To be completed in Phase 9._

Provides: `GEMINI_API_KEY`, `GEMINI_MODEL` (default `gemini-flash-lite-latest`).
To pin a model id your key can access, list available models and set
`GEMINI_MODEL`.

## 5. Vercel (deploy)

_To be completed in Phase 9._

Sets: `OWNER_PHONE`, `USER_TZ`, and all keys above as project environment
variables. Route handlers only; no UI.
