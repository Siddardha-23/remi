import { describe, it, expect, vi } from "vitest";

import {
  createWhatsAppChannel,
  parseInboundPayload,
  type FetchLike,
} from "../../../src/adapters/messaging/whatsapp";
import {
  REMINDER_BUTTONS,
  TASK_REMINDER_TEMPLATE_BUTTONS,
} from "../../../src/adapters/messaging/index";

/**
 * Unit tests for the WhatsApp adapter with HTTP mocked — no real Cloud API call
 * (task 3.2). Covers parseInbound mapping (text / button / reply-quote) and the
 * exact outbound request bodies for sendText, sendButtons, sendTemplate.
 */

const SEND_OK = JSON.stringify({
  messaging_product: "whatsapp",
  messages: [{ id: "wamid.OUT123" }],
});

function okFetch(): FetchLike {
  return vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    text: () => Promise.resolve(SEND_OK),
  });
}

function channel(fetchImpl: FetchLike) {
  return createWhatsAppChannel({
    token: "TOKEN",
    phoneNumberId: "PNID",
    fetchImpl,
    baseUrl: "https://graph.test/v23.0",
  });
}

function bodyOf(fetchImpl: FetchLike): Record<string, unknown> {
  const call = (fetchImpl as unknown as { mock: { calls: unknown[][] } }).mock.calls[0];
  const init = call?.[1] as { body: string };
  return JSON.parse(init.body) as Record<string, unknown>;
}

describe("parseInbound", () => {
  it("maps a plain text message", () => {
    const payload = {
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    id: "wamid.T1",
                    from: "919876543210",
                    timestamp: "1700000000",
                    type: "text",
                    text: { body: "pay rent tomorrow 6pm" },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const out = parseInboundPayload(payload);
    expect(out).toEqual([
      {
        waMessageId: "wamid.T1",
        from: "919876543210",
        timestamp: "1700000000",
        kind: "text",
        text: "pay rent tomorrow 6pm",
        buttonPayload: undefined,
        replyToMessageId: undefined,
      },
    ]);
  });

  it("maps an interactive quick-reply button tap", () => {
    const payload = {
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    id: "wamid.B1",
                    from: "919876543210",
                    timestamp: "1700000100",
                    type: "interactive",
                    interactive: {
                      type: "button_reply",
                      button_reply: { id: "done", title: "Done" },
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const out = parseInboundPayload(payload);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      waMessageId: "wamid.B1",
      kind: "button",
      buttonPayload: "done",
      text: "Done",
    });
  });

  it("captures a context.id reply quote", () => {
    const payload = {
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    id: "wamid.R1",
                    from: "919876543210",
                    type: "text",
                    text: { body: "make that 6pm" },
                    context: { id: "wamid.QUOTED" },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const out = parseInboundPayload(payload);
    expect(out[0]?.replyToMessageId).toBe("wamid.QUOTED");
  });

  it("ignores status callbacks and unknown message types", () => {
    expect(parseInboundPayload({ entry: [{ changes: [{ value: { statuses: [{}] } }] }] })).toEqual([]);
    expect(
      parseInboundPayload({
        entry: [
          {
            changes: [
              { value: { messages: [{ id: "x", from: "9", type: "image", image: {} }] } },
            ],
          },
        ],
      }),
    ).toEqual([]);
  });

  it("returns empty for malformed input", () => {
    expect(parseInboundPayload(null)).toEqual([]);
    expect(parseInboundPayload({})).toEqual([]);
    expect(parseInboundPayload("nope")).toEqual([]);
  });
});

describe("sendText", () => {
  it("POSTs the text body to the messages endpoint with auth", async () => {
    const f = okFetch();
    const result = await channel(f).sendText("919876543210", "hello");

    const call = (f as unknown as { mock: { calls: unknown[][] } }).mock.calls[0];
    expect(call?.[0]).toBe("https://graph.test/v23.0/PNID/messages");
    const init = call?.[1] as { method: string; headers: Record<string, string> };
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe("Bearer TOKEN");
    expect(init.headers["Content-Type"]).toBe("application/json");

    expect(bodyOf(f)).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "919876543210",
      type: "text",
      text: { preview_url: false, body: "hello" },
    });
    expect(result.channelMessageId).toBe("wamid.OUT123");
  });

  it("adds a context message_id when replying", async () => {
    const f = okFetch();
    await channel(f).sendText("919", "re", { replyToMessageId: "wamid.IN" });
    expect(bodyOf(f).context).toEqual({ message_id: "wamid.IN" });
  });
});

describe("sendButtons", () => {
  it("builds the three free-form reminder quick-reply buttons", async () => {
    const f = okFetch();
    await channel(f).sendButtons("919", "Reminder: pay rent", [...REMINDER_BUTTONS]);
    const body = bodyOf(f);
    expect(body.type).toBe("interactive");
    const interactive = body.interactive as {
      type: string;
      body: { text: string };
      action: { buttons: Array<{ type: string; reply: { id: string; title: string } }> };
    };
    expect(interactive.type).toBe("button");
    expect(interactive.body.text).toBe("Reminder: pay rent");
    expect(interactive.action.buttons).toEqual([
      { type: "reply", reply: { id: "done", title: "Done" } },
      { type: "reply", reply: { id: "snooze_1h", title: "Snooze 1h" } },
      { type: "reply", reply: { id: "tomorrow", title: "Tomorrow" } },
    ]);
  });
});

describe("sendTemplate", () => {
  it("builds the task_reminder template body + Done/Snooze buttons", async () => {
    const f = okFetch();
    await channel(f).sendTemplate("919", {
      name: "task_reminder",
      languageCode: "en",
      bodyParams: ["pay rent", "6:00 PM"],
      buttonPayloads: [...TASK_REMINDER_TEMPLATE_BUTTONS],
    });
    const template = bodyOf(f).template as {
      name: string;
      language: { code: string };
      components: Array<Record<string, unknown>>;
    };
    expect(template.name).toBe("task_reminder");
    expect(template.language).toEqual({ code: "en" });
    expect(template.components[0]).toEqual({
      type: "body",
      parameters: [
        { type: "text", text: "pay rent" },
        { type: "text", text: "6:00 PM" },
      ],
    });
    expect(template.components).toHaveLength(3);
    expect(template.components[1]).toEqual({
      type: "button",
      sub_type: "quick_reply",
      index: 0,
      parameters: [{ type: "payload", payload: "done" }],
    });
    expect(template.components[2]).toMatchObject({ index: 1, parameters: [{ payload: "snooze_1h" }] });
  });

  it("omits the body component when there are no params (daily_digest edge)", async () => {
    const f = okFetch();
    await channel(f).sendTemplate("919", {
      name: "daily_digest",
      languageCode: "en",
      bodyParams: [],
    });
    const template = bodyOf(f).template as { components: unknown[] };
    expect(template.components).toEqual([]);
  });
});

describe("send error handling", () => {
  it("throws with status and detail when the Cloud API rejects the send", async () => {
    const f: FetchLike = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      text: () => Promise.resolve('{"error":{"message":"bad"}}'),
    });
    await expect(channel(f).sendText("919", "x")).rejects.toThrow(/400/);
  });
});
