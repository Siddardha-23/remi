/**
 * The `MessagingChannel` port (structure.md). Core logic and services depend
 * only on this interface; the WhatsApp class (whatsapp.ts) is the only MVP
 * implementation. A Telegram class could be added later without touching core.
 */

/** A quick-reply button on a free-form interactive message. */
export interface Button {
  /** Stable payload echoed back in the inbound reply (used by core/match). */
  id: string;
  /** Visible button label. */
  title: string;
}

/** A WhatsApp template send: a pre-approved template plus its parameters. */
export interface TemplateSpec {
  /** Approved template name, e.g. `task_reminder` (design §7.1). */
  name: string;
  /** BCP-47 language code the template was approved under, e.g. `en`. */
  languageCode: string;
  /** Ordered body `{{1}}`, `{{2}}` … substitutions. */
  bodyParams: string[];
  /**
   * Quick-reply button payloads, in the order the buttons appear in the
   * approved template. `task_reminder` carries Done / Snooze (design §7.1).
   */
  buttonPayloads?: string[];
}

/** Result of a send: the channel's own message id when the send succeeded. */
export interface SendResult {
  /** Provider message id (WhatsApp `wamid…`), or null if none was returned. */
  channelMessageId: string | null;
}

/** Optional send parameters common to the text/button/template methods. */
export interface SendOptions {
  /** Quote/reply to a specific inbound message by its channel message id. */
  replyToMessageId?: string;
}

/** The kind of inbound a parsed WhatsApp payload resolved to. */
export type InboundKind = "text" | "button";

/** One normalised inbound message produced by `parseInbound`. */
export interface InboundMessage {
  /** Provider message id (`wamid…`); deduped on this (structure.md). */
  waMessageId: string;
  /** Sender in E.164-ish WhatsApp form (digits, no `+`), as sent by Meta. */
  from: string;
  /** Unix seconds timestamp from the webhook, when present. */
  timestamp: string | undefined;
  kind: InboundKind;
  /** Text body for `text`; the button title for `button`. */
  text: string | undefined;
  /** For `button`: the quick-reply payload the owner tapped. */
  buttonPayload: string | undefined;
  /** `context.id`: the channel message id this message replies to, if any. */
  replyToMessageId: string | undefined;
}

/** A provider-agnostic raw inbound request (parsed JSON body + nothing else). */
export type RawInbound = unknown;

export interface MessagingChannel {
  sendText(to: string, body: string, opts?: SendOptions): Promise<SendResult>;
  sendButtons(
    to: string,
    body: string,
    buttons: Button[],
    opts?: SendOptions,
  ): Promise<SendResult>;
  sendTemplate(to: string, template: TemplateSpec): Promise<SendResult>;
  parseInbound(req: RawInbound): InboundMessage[];
}
