// Static privacy policy page. Served as plain HTML so it needs no React layout
// (this app is route-handler-only). Required by Meta to publish the app.

const OWNER_CONTACT = "mannesiddardha@gmail.com";
const LAST_UPDATED = "December 19, 2026";

const HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Remi — Privacy Policy</title>
<style>
  body { font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
         max-width: 720px; margin: 40px auto; padding: 0 20px; line-height: 1.6;
         color: #1a1a1a; }
  h1 { font-size: 1.6rem; } h2 { font-size: 1.15rem; margin-top: 1.8rem; }
  code { background: #f2f2f2; padding: 1px 5px; border-radius: 4px; }
  footer { margin-top: 3rem; color: #666; font-size: 0.85rem; }
</style>
</head>
<body>
<h1>Remi — Privacy Policy</h1>
<p><em>Last updated: ${LAST_UPDATED}</em></p>

<p>Remi is a private, single-user personal reminder assistant operated over
WhatsApp. It is used by and serves exactly one person: its owner. It is not a
public service and does not have other users.</p>

<h2>What data Remi handles</h2>
<p>Remi processes only the WhatsApp messages the owner sends to it, and the
reminders, tasks, and notes the owner asks it to keep. This may include the
message text, timestamps, and the owner's WhatsApp phone number.</p>

<h2>How it is used</h2>
<p>The data is used solely to provide the owner's own reminder and task-tracking
features — capturing tasks, sending reminders back to the owner, and answering
the owner's questions about their own saved items. Message text is sent to
Google's Vertex AI only to interpret the owner's request; it is not used to
train models and is not shared for any other purpose.</p>

<h2>Storage</h2>
<p>Data is stored in a private database (Supabase/PostgreSQL) accessible only to
the owner. It is retained until the owner deletes it.</p>

<h2>Sharing</h2>
<p>Remi does not sell, rent, or share data with third parties. The only external
services involved are the infrastructure Remi runs on (Meta WhatsApp Cloud API
for messaging, Google Vertex AI for language understanding, and hosting/database
providers), each used only to deliver the owner's own functionality.</p>

<h2>Data deletion</h2>
<p>The owner may delete any stored item at any time by instructing Remi, or
request full deletion of all stored data by contacting
<a href="mailto:${OWNER_CONTACT}">${OWNER_CONTACT}</a>.</p>

<h2>Contact</h2>
<p>For any question about this policy, contact
<a href="mailto:${OWNER_CONTACT}">${OWNER_CONTACT}</a>.</p>

<footer>Remi is a personal project operated for a single owner. This page exists
to satisfy platform requirements for the app that powers it.</footer>
</body>
</html>`;

export function GET() {
  return new Response(HTML, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}
