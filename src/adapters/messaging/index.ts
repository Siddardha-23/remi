/**
 * Messaging adapter barrel: the `MessagingChannel` port, the WhatsApp
 * implementation, and the reminder button/template presets from design §7.1.
 */

export type {
  Button,
  InboundKind,
  InboundMessage,
  MessagingChannel,
  RawInbound,
  SendOptions,
  SendResult,
  TemplateSpec,
} from "./channel";

export {
  createWhatsAppChannel,
  parseInboundPayload,
  type FetchLike,
  type WhatsAppChannelOptions,
} from "./whatsapp";

import type { Button } from "./channel";

/**
 * Quick-reply button payloads carried on free-form reminders and templates.
 * The payloads are stable ids that `core/match` resolves back to an action.
 */
export const BUTTON_DONE = "done";
export const BUTTON_SNOOZE_1H = "snooze_1h";
export const BUTTON_TOMORROW = "tomorrow";

/**
 * The three quick-reply buttons on a FREE-FORM reminder: Done / Snooze 1h /
 * Tomorrow (task 3.2). Free-form interactive messages may carry up to three
 * reply buttons, so all three fit.
 */
export const REMINDER_BUTTONS: readonly Button[] = [
  { id: BUTTON_DONE, title: "Done" },
  { id: BUTTON_SNOOZE_1H, title: "Snooze 1h" },
  { id: BUTTON_TOMORROW, title: "Tomorrow" },
];

/**
 * The quick-reply button payloads on the approved `task_reminder` TEMPLATE:
 * Done / Snooze only (design §7.1 — the approved decision). Order matches the
 * template's button order in Business Manager.
 */
export const TASK_REMINDER_TEMPLATE_BUTTONS: readonly string[] = [
  BUTTON_DONE,
  BUTTON_SNOOZE_1H,
];
