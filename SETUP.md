# Remi — Setup

Step-by-step provisioning for the single-owner deployment. Follow the sections
in order: each one produces the environment variables the next needs. Every key
listed here appears in `.env.example`; copy that file to `.env.local` for local
runs and set the same keys as Vercel project environment variables for the
deployed app.

Remi is a personal tool for **one** owner: exactly one accepted sender and one
recipient, the owner's phone number (`OWNER_PHONE`, E.164, e.g. `+9199…`).

Values only you can supply are marked **(owner-supplied)**. Secrets never go in
git — keep them in `.env.local` and Vercel's encrypted env store.

---

## Order of setup

1. Meta WhatsApp Cloud API (app, test number, recipient, webhook, templates)
2. Supabase (Postgres database + migrations)
3. Upstash QStash (the 5-minute tick schedule + signature keys)
4. Vertex AI (GCP project, service-account key, model id)
5. Vercel (deploy + all environment variables)
6. Local simulator (optional pre-Meta testing)
7. Pre-launch verification checklist

---

## 1. Meta WhatsApp Cloud API

Provides: `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET`,
`WHATSAPP_VERIFY_TOKEN`, and the two approved message templates.

### 1.1 Create the developer app

1. Sign in at <https://developers.facebook.com/> with your Meta account.
2. **My Apps → Create App → Business** (type: Business). Name it e.g. `remi`.
3. In the app dashboard, **Add product → WhatsApp → Set up**. This creates a
   WhatsApp **test number** (a Meta-hosted sender) and a sandbox you can use
   before registering your own number.

### 1.2 Note the phone number id and a token

1. Under **WhatsApp → API Setup** you will see a **test "From" number** and its
   **Phone number ID**. Copy the Phone number ID into
   `WHATSAPP_PHONE_NUMBER_ID`.
2. The same page shows a temporary **access token** (valid ~24h). Copy it into
   `WHATSAPP_TOKEN` for first tests. For a long-lived token, create a **System
   User** in Meta Business Settings, assign it the WhatsApp app with
   `whatsapp_business_messaging` + `whatsapp_business_management` permissions,
   and generate a permanent token. Replace `WHATSAPP_TOKEN` with it before
   launch. **(owner-supplied)**

### 1.3 Add the owner's +91 number as a test recipient

Meta only delivers to pre-approved recipients while the app is in test mode.

1. **WhatsApp → API Setup → "To" field → Manage phone number list → Add phone
   number.**
2. Enter the owner's number in E.164 (e.g. `+9199XXXXXXXX`) — the same value you
   put in `OWNER_PHONE`. Confirm the OTP WhatsApp sends to that number.
   **(owner-supplied)**

### 1.4 App secret

1. **App Settings → Basic → App Secret → Show.** Copy it into
   `WHATSAPP_APP_SECRET`. Remi uses this to verify the `X-Hub-Signature-256`
   HMAC over the raw POST body on every inbound webhook. **(owner-supplied)**

### 1.5 Webhook URL + verify token

1. Choose any hard-to-guess string for `WHATSAPP_VERIFY_TOKEN` (e.g. a 32-char
   random value). This is the token you choose; it is **not** issued by Meta.
   **(owner-supplied)**
2. Deploy first (section 5) so you have a public URL, then come back here.
3. **WhatsApp → Configuration → Webhook → Edit.** Set:
   - **Callback URL:** `https://<your-vercel-app>.vercel.app/api/webhook`
   - **Verify token:** the exact `WHATSAPP_VERIFY_TOKEN` value above.
   Meta sends a GET handshake (`hub.mode`, `hub.verify_token`, `hub.challenge`);
   Remi's `GET /api/webhook` echoes the challenge only when the token matches.
4. Under **Webhook fields**, subscribe to **`messages`**.

### 1.6 Submit the two utility templates

Both are **utility** category with strictly transactional wording so Meta does
not recategorise them as marketing. Submit them in **Meta Business Manager →
WhatsApp Manager → Message templates → Create template**, exactly as below.

> After submitting, **confirm the final wording and variable placeholders in the
> Business Manager editor** — Meta's editor sometimes normalises whitespace or
> requires a sample value for a trailing variable. If Meta rejects a buttonless
> body that ends in a variable, the agreed fallback (design §7.1) is to append a
> short fixed suffix to the body so the variable is not last; record whatever
> wording Meta actually approves in section 7 below.

**`task_reminder`** — category **Utility**, language **English**, buttons:
two **Quick reply** buttons labelled `Done` and `Snooze`.

Body:

```
Reminder: {{1}} is due at {{2}}. Reply Done when finished, or Snooze to be reminded later.
```

- `{{1}}` = task title, `{{2}}` = due time (local). Buttons: `Done`, `Snooze`.

**`daily_digest`** — category **Utility**, language **English**, no buttons.

Body:

```
Your task summary: {{1}}
```

- `{{1}}` = the digest / evening-review summary text, built by code.

Templates are only used when the 24-hour service window is closed (a reminder or
digest that must go out with no recent inbound). While the window is open, Remi
replies free-form (cheaper, no template needed).

---

## 2. Supabase (Postgres)

Provides: `DATABASE_URL`.

1. Create a project at <https://supabase.com/> (free tier is enough).
   **(owner-supplied)** — choose a region close to the owner.
2. **Project Settings → Database → Connection string → URI.** Copy the
   connection string and put it in `DATABASE_URL`. Use the connection-pooler URI
   (port `6543`, `...pooler.supabase.com`) for the serverless Vercel runtime;
   append `?sslmode=require`. Keep the direct URI (port `5432`) handy for
   running migrations from your machine.
3. Apply the committed migrations (creates all tables, indexes, and the
   full-text `tsvector` columns + GIN indexes):

   ```powershell
   $env:DATABASE_URL = '<your direct Supabase URI>'
   npm run db:migrate
   ```

   This applies `drizzle/0000_*` (schema) then `drizzle/0001_fulltext.sql`
   (generated `search` columns + GIN indexes used by the history search).

The database is the single source of truth: reminders, nags, and digests are
driven by ordinary code reading these tables, never by an LLM call.

### Local Postgres for tests (optional)

The DB-gated test suites skip cleanly when `DATABASE_URL` is unset. To run them
against a throwaway Postgres (Docker):

```powershell
docker run -d --name remi-testpg -e POSTGRES_PASSWORD=postgres -p 55432:5432 postgres:16
$env:DATABASE_URL = 'postgres://postgres:postgres@localhost:55432/postgres'
npm run db:migrate
npm test            # all suites run; 0 skipped for the DB gate
docker rm -f remi-testpg
```

---

## 3. Upstash QStash

Provides: `QSTASH_CURRENT_SIGNING_KEY`, `QSTASH_NEXT_SIGNING_KEY`,
`QSTASH_TOKEN`, `QSTASH_URL`, and the 5-minute schedule → `POST /api/tick`.

QStash drives the clock: every 5 minutes it calls `/api/tick`, which fires due
reminders, nags, the morning digest (07:30 local), and the evening review (20:30
local). Vercel Hobby cron only runs once a day and imprecisely, so QStash is
used instead.

1. Create an account at <https://upstash.com/> and open the **QStash** tab.
2. **Request Builder / Schedules → Create Schedule:**
   - **Destination URL:** `https://<your-vercel-app>.vercel.app/api/tick`
   - **Schedule (cron):** `*/5 * * * *` (every 5 minutes)
   - **Method:** `POST`
   QStash signs each request with a JWT in the `Upstash-Signature` header.
   **(owner-supplied destination URL)**
3. From the **QStash dashboard**, copy:
   - **Current Signing Key** → `QSTASH_CURRENT_SIGNING_KEY`
   - **Next Signing Key** → `QSTASH_NEXT_SIGNING_KEY`
   - **QSTASH_TOKEN** (used if you ever publish messages programmatically) →
     `QSTASH_TOKEN`
   Remi verifies the signature with the current key and falls back to the next
   key (so Upstash key rotation does not break the tick).

### `QSTASH_URL`

`QSTASH_URL` is the public URL of the deployed `/api/tick` endpoint. The tick
route passes it to `Receiver.verify` as the expected **subject** (the URL the
JWT was signed for), so a signature replayed against a different URL is
rejected. When `QSTASH_URL` is unset the route falls back to the incoming
`request.url`. **Set `QSTASH_URL` in production:** the `@upstash/qstash` type
docs warn `request.url` can differ from the real public URL behind a proxy or
when the server binds `0.0.0.0`, so the env value is the robust setting; the
fallback exists only for local/simulator runs.

Set it to the same URL as the schedule destination, e.g.
`https://<your-vercel-app>.vercel.app/api/tick`.

---

## 4. Vertex AI

Provides: `GOOGLE_VERTEX_PROJECT`, `GOOGLE_VERTEX_LOCATION`,
`GOOGLE_VERTEX_CREDENTIALS_JSON`, `GEMINI_MODEL` (default
`gemini-flash-lite-latest`).

Remi makes **one** Gemini call per inbound message — the model extracts fields
(title, date/time phrases, recurrence, category, intent) as JSON. It never
resolves timestamps and never answers task/history questions from model memory;
those come from the database. The call runs against **Vertex AI** (the owner's
explicit choice over the Gemini Developer API key — it needs a billing-enabled
GCP project and service-account-key auth; see tech.md §1).

1. **Create or select a GCP project** at
   <https://console.cloud.google.com/projectcreate>. Note its **project id**
   (the lowercase id, not the numeric project number) → `GOOGLE_VERTEX_PROJECT`.
   **(owner-supplied)**
2. **Enable billing** on that project: Console → **Billing** → link a billing
   account. Vertex AI calls are billed to this account.
3. **Enable the Vertex AI API** (`aiplatform.googleapis.com`):

   ```powershell
   gcloud services enable aiplatform.googleapis.com --project <PROJECT_ID>
   ```

   Or Console → **APIs & Services → Enable APIs → "Vertex AI API" → Enable**.
4. **Create a service account** with the **Vertex AI User** role
   (`roles/aiplatform.user`):

   ```powershell
   gcloud iam service-accounts create remi-vertex --project <PROJECT_ID>
   gcloud projects add-iam-policy-binding <PROJECT_ID> `
     --member "serviceAccount:remi-vertex@<PROJECT_ID>.iam.gserviceaccount.com" `
     --role roles/aiplatform.user
   ```
5. **Create and download a JSON key** for that service account:

   ```powershell
   gcloud iam service-accounts keys create remi-vertex-key.json `
     --iam-account remi-vertex@<PROJECT_ID>.iam.gserviceaccount.com
   ```

   Or Console → the service account → **Keys → Add key → Create new key →
   JSON**. Keep this file secret and out of git.
6. **Base64-encode the key** and set `GOOGLE_VERTEX_CREDENTIALS_JSON` to the
   result (one line, no newlines). Remi decodes it at startup and hands the
   credentials to Google's auth library inline — no key file on disk, which
   suits Vercel's read-only serverless filesystem.

   Windows PowerShell:

   ```powershell
   [Convert]::ToBase64String([IO.File]::ReadAllBytes("remi-vertex-key.json"))
   ```

   macOS / Linux:

   ```bash
   base64 -w0 remi-vertex-key.json   # macOS: base64 -i remi-vertex-key.json
   ```

   Delete the plaintext key file afterward; the base64 env var is the only copy
   Remi needs.
7. **Set the region** → `GOOGLE_VERTEX_LOCATION`, e.g. `us-central1` (a
   reasonable default). Pick a region where Vertex AI serves the Gemini model
   you want.
8. `GEMINI_MODEL` defaults to **`gemini-flash-lite-latest`**, the Flash-Lite
   `-latest` alias, which always resolves to the current cheapest Flash-Lite;
   **the default works on Vertex**. Leave it unless you want to pin a specific
   id. **To list the Gemini models available in your region** and pick one:

   ```powershell
   gcloud ai models list --region <GOOGLE_VERTEX_LOCATION> --project <PROJECT_ID>
   ```

   (or see <https://cloud.google.com/vertex-ai/generative-ai/docs/learn/models>).
   Set `GEMINI_MODEL` to the model id you want. Remi fails fast with a clear
   message if the configured model is rejected by the API (HTTP 400/403/404).

---

## 5. Vercel (deploy)

Sets: `OWNER_PHONE`, `USER_TZ`, and every key from sections 1–4 as project
environment variables. Route handlers only — there is no UI.

1. Push this repo to GitHub and **Import Project** at <https://vercel.com/>.
   The project is Next.js (App Router); accept the detected framework. Use the
   **Hobby** plan.
2. **Project → Settings → Environment Variables.** Add every variable below
   (Production, and Preview if you use preview deploys). These are the exact
   keys in `.env.example`:

   | Variable | Source | Notes |
   |---|---|---|
   | `OWNER_PHONE` | you | E.164, the only accepted sender/recipient, e.g. `+9199XXXXXXXX`. **(owner-supplied)** |
   | `USER_TZ` | you | IANA zone for parsing/reminders/digests/quiet hours. Default `America/Phoenix`; the owner can change it later by messaging `set timezone Asia/Kolkata`. |
   | `WHATSAPP_TOKEN` | §1.2 | Long-lived System-User token for production. |
   | `WHATSAPP_PHONE_NUMBER_ID` | §1.2 | WhatsApp sender's phone number id. |
   | `WHATSAPP_APP_SECRET` | §1.4 | Verifies the inbound webhook HMAC. |
   | `WHATSAPP_VERIFY_TOKEN` | §1.5 | The handshake token you chose. |
   | `GOOGLE_VERTEX_PROJECT` | §4 | GCP project id for Vertex AI. |
   | `GOOGLE_VERTEX_LOCATION` | §4 | Vertex AI region, e.g. `us-central1`. |
   | `GOOGLE_VERTEX_CREDENTIALS_JSON` | §4 | Base64-encoded service-account key JSON. **(secret)** |
   | `GEMINI_MODEL` | §4 | Default `gemini-flash-lite-latest`. |
   | `DATABASE_URL` | §2 | Supabase pooler URI, `?sslmode=require`. |
   | `QSTASH_CURRENT_SIGNING_KEY` | §3 | Tick signature (current). |
   | `QSTASH_NEXT_SIGNING_KEY` | §3 | Tick signature (rotation fallback). |
   | `QSTASH_TOKEN` | §3 | QStash publish token. |
   | `QSTASH_URL` | §3 | Public `/api/tick` URL; the expected JWT subject. |
   | `DEFAULT_REMINDER_TIME` | you | `HH:MM` local, used when a task has a date but no time. Default `09:00`. |
   | `DAILY_LLM_CALL_CAP` | you | Max Gemini calls per day; hit → notify once, degrade. Default `500`. |
   | `MAX_TEMPLATES_PER_DAY` | you | Max template sends per day. Default `15`. |

3. **Deploy.** Take the resulting `https://<app>.vercel.app` URL and finish the
   webhook (§1.5) and QStash schedule + `QSTASH_URL` (§3), which need the live
   URL.
4. Send a WhatsApp message from the owner's number to the test number and
   confirm Remi replies. Wait for a tick (≤5 min) or run the simulator (§6) to
   confirm reminders fire.

Behaviour reminders: morning digest 07:30 local, evening review 20:30 local,
quiet hours 22:00–07:00 (sends held to 07:00). Reminders and digests run on
plain code reading the database and never depend on an LLM call succeeding.

---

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

---

## 7. Pre-launch verification checklist

Re-verify these at launch because the external facts drift over time. Record the
checked value and date in the "Result" column before going live.

| # | Check | How to verify | Expected / baseline | Result (fill in) |
|---|---|---|---|---|
| 7.1 | **WhatsApp India rate card.** Confirm the current utility-template price and the free service-conversation allowance, so the template cap and cost assumptions still hold. | Meta's official pricing page: <https://business.whatsapp.com/products/platform-pricing> (per-message billing since 1 Jul 2025). Check the **India** utility rate and the free service-message allowance. | Baseline (spec time): utility template ≈ **₹0.115 + 18% GST** per delivered message; free-form/service replies **free up to 1,000 per number per month**, then service rate. | _date: ____ rate: ____ free allowance: _____ |
| 7.2 | **Gemini model id Vertex can actually serve.** Make sure `GEMINI_MODEL` resolves to a model available for `generateContent` in `GOOGLE_VERTEX_LOCATION`. | `gcloud ai models list --region <GOOGLE_VERTEX_LOCATION> --project <PROJECT_ID>`, or the Vertex model docs. Confirm the Vertex AI API is enabled and the service account has `roles/aiplatform.user`. | `gemini-flash-lite-latest` resolves and is callable. If not, pin an id the region serves. Remi fails fast on a rejected model (400/403/404). | _date: ____ model used: _____ |
| 7.3 | **Template approval status.** Both templates must be **Approved** before reminders can go out while the window is closed. | Meta Business Manager → WhatsApp Manager → Message templates. Check status of `task_reminder` and `daily_digest`. | Both **Approved**, category **Utility**. Record the exact approved body wording (per the §1.6 note about editor normalisation / trailing-variable fallback). | _date: ____ task_reminder: ____ daily_digest: ____ approved wording notes: _____ |

Also confirm end to end before launch:

- [ ] GET handshake succeeds (webhook shows **Verified** / green in Meta).
- [ ] A real inbound from `OWNER_PHONE` gets a reply (24h window open → free-form).
- [ ] A scheduled reminder fires at the next tick and nags until acted on.
- [ ] `npm run db:migrate` has been applied to the production `DATABASE_URL`.
- [ ] All Vercel env vars from §5 are set for Production.
