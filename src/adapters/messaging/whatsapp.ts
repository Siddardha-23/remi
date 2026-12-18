/**
 * WhatsApp Cloud API implementation of the `MessagingChannel` port (design §9,
 * tech.md item 4/5). Thin: it builds the exact Cloud API request bodies, POSTs
 * them to `/{phone_number_id}/messages`, and maps inbound webhook payloads into
 * `InboundMessage[]`. No business logic lives here.
 *
 * Send shapes (Cloud API v23.0):
 *  - text        → { type: "text", text: { body } }
 *  - buttons     → { type: "interactive", interactive: { type: "button", … } }
 *  - template    → { type: "template", template: { name, language, components } }
 * A reply-quote is a `context: { message_id }` field on the outbound body.
 *
 * `parseInbound` reads `entry[].changes[].value.messages[]`, and handles plain
 * text, interactive quick-reply button taps, and `context.id` reply quotes.
 */

import type {
  Button,
  InboundMessage,
  MessagingChannel,
  RawInbound,
  SendOptions,
  SendResult,
  TemplateSpec,
} from "./channel";

const GRAPH_BASE_URL = "https://graph.facebook.com/v23.0";

/** Minimal `fetch` surface so tests can inject a mock without a real network. */
export type FetchLike = (
  input: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
  },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface WhatsAppChannelOptions {
  /** WhatsApp Cloud API access token (bearer). */
  token: string;
  /** The sending phone number id (path segment of the messages endpoint). */
  phoneNumberId: string;
  /** Injectable fetch for tests; defaults to the global `fetch`. */
  fetchImpl?: FetchLike;
  /** Override the Graph base URL (tests); defaults to the v23.0 endpoint. */
  baseUrl?: string;
}

/** The common envelope every outbound Cloud API message shares. */
interface OutboundEnvelope {
  messaging_product: "whatsapp";
  recipient_type: "individual";
  to: string;
  context?: { message_id: string };
}

function envelope(to: string, opts?: SendOptions): OutboundEnvelope {
  const base: OutboundEnvelope = {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
  };
  if (opts?.replyToMessageId !== undefined) {
    base.context = { message_id: opts.replyToMessageId };
  }
  return base;
}

/** Extract the WhatsApp message id (`wamid…`) from a send response, if any. */
function readChannelMessageId(parsed: unknown): string | null {
  if (parsed !== null && typeof parsed === "object" && "messages" in parsed) {
    const messages = (parsed as { messages?: unknown }).messages;
    if (Array.isArray(messages) && messages.length > 0) {
      const first = messages[0];
      if (first !== null && typeof first === "object" && "id" in first) {
        const id = (first as { id?: unknown }).id;
        if (typeof id === "string") {
          return id;
        }
      }
    }
  }
  return null;
}

export function createWhatsAppChannel(
  options: WhatsAppChannelOptions,
): MessagingChannel {
  const fetchImpl: FetchLike =
    options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const baseUrl = options.baseUrl ?? GRAPH_BASE_URL;
  const endpoint = `${baseUrl}/${options.phoneNumberId}/messages`;

  async function post(body: Record<string, unknown>): Promise<SendResult> {
    const res = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${options.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const raw = await res.text();
    if (!res.ok) {
      throw new Error(
        `WhatsApp send failed (${res.status}): ${raw.slice(0, 500)}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    return { channelMessageId: readChannelMessageId(parsed) };
  }

  return {
    async sendText(to, textBody, opts) {
      return post({
        ...envelope(to, opts),
        type: "text",
        text: { preview_url: false, body: textBody },
      });
    },

    async sendButtons(to, textBody, buttons: Button[], opts) {
      return post({
        ...envelope(to, opts),
        type: "interactive",
        interactive: {
          type: "button",
          body: { text: textBody },
          action: {
            buttons: buttons.map((b) => ({
              type: "reply",
              reply: { id: b.id, title: b.title },
            })),
          },
        },
      });
    },

    async sendTemplate(to, template: TemplateSpec) {
      const components: Array<Record<string, unknown>> = [];
      if (template.bodyParams.length > 0) {
        components.push({
          type: "body",
          parameters: template.bodyParams.map((text) => ({
            type: "text",
            text,
          })),
        });
      }
      if (template.buttonPayloads !== undefined) {
        template.buttonPayloads.forEach((payload, index) => {
          components.push({
            type: "button",
            sub_type: "quick_reply",
            index,
            parameters: [{ type: "payload", payload }],
          });
        });
      }
      return post({
        ...envelope(to),
        type: "template",
        template: {
          name: template.name,
          language: { code: template.languageCode },
          components,
        },
      });
    },

    parseInbound(req: RawInbound): InboundMessage[] {
      return parseInboundPayload(req);
    },
  };
}

/**
 * Pure mapping of a WhatsApp webhook payload into `InboundMessage[]`. Exported
 * so it can be unit-tested directly against sample payloads. Unknown message
 * types and status-only callbacks are ignored (return empty).
 */
export function parseInboundPayload(req: RawInbound): InboundMessage[] {
  const out: InboundMessage[] = [];
  if (req === null || typeof req !== "object") {
    return out;
  }
  const entries = (req as { entry?: unknown }).entry;
  if (!Array.isArray(entries)) {
    return out;
  }
  for (const entry of entries) {
    const changes = (entry as { changes?: unknown } | null)?.changes;
    if (!Array.isArray(changes)) {
      continue;
    }
    for (const change of changes) {
      const value = (change as { value?: unknown } | null)?.value;
      const messages = (value as { messages?: unknown } | null)?.messages;
      if (!Array.isArray(messages)) {
        continue;
      }
      for (const message of messages) {
        const mapped = mapMessage(message);
        if (mapped !== null) {
          out.push(mapped);
        }
      }
    }
  }
  return out;
}

function mapMessage(message: unknown): InboundMessage | null {
  if (message === null || typeof message !== "object") {
    return null;
  }
  const m = message as Record<string, unknown>;
  const waMessageId = typeof m.id === "string" ? m.id : undefined;
  const from = typeof m.from === "string" ? m.from : undefined;
  if (waMessageId === undefined || from === undefined) {
    return null;
  }
  const timestamp = typeof m.timestamp === "string" ? m.timestamp : undefined;
  const replyToMessageId = readContextId(m.context);
  const type = typeof m.type === "string" ? m.type : undefined;

  if (type === "text") {
    const body = (m.text as { body?: unknown } | undefined)?.body;
    if (typeof body !== "string") {
      return null;
    }
    return {
      waMessageId,
      from,
      timestamp,
      kind: "text",
      text: body,
      buttonPayload: undefined,
      replyToMessageId,
    };
  }

  if (type === "interactive") {
    const interactive = m.interactive as
      | { type?: unknown; button_reply?: unknown }
      | undefined;
    const reply = interactive?.button_reply as
      | { id?: unknown; title?: unknown }
      | undefined;
    if (reply === undefined) {
      return null;
    }
    const payload = typeof reply.id === "string" ? reply.id : undefined;
    const title = typeof reply.title === "string" ? reply.title : undefined;
    if (payload === undefined) {
      return null;
    }
    return {
      waMessageId,
      from,
      timestamp,
      kind: "button",
      text: title,
      buttonPayload: payload,
      replyToMessageId,
    };
  }

  return null;
}

function readContextId(context: unknown): string | undefined {
  if (context !== null && typeof context === "object" && "id" in context) {
    const id = (context as { id?: unknown }).id;
    if (typeof id === "string") {
      return id;
    }
  }
  return undefined;
}
