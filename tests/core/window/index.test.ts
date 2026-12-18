import { describe, it, expect } from "vitest";
import { decide } from "../../../src/core/window/index";

const NOW = new Date("2025-06-01T12:00:00Z");
const counters = { templatesSentToday: 0, maxTemplatesPerDay: 15 };

describe("window decide", () => {
  it("free-form while the window is open (inbound within 24h)", () => {
    const state = { lastInboundAt: new Date("2025-06-01T06:00:00Z") };
    expect(decide("reminder", NOW, state, counters)).toBe("freeform");
  });

  it("template when closed, kind has a template, under cap", () => {
    const state = { lastInboundAt: new Date("2025-05-30T06:00:00Z") };
    expect(decide("reminder", NOW, state, counters)).toBe("template");
    expect(decide("digest", NOW, state, counters)).toBe("template");
  });

  it("skip when closed and the template cap is reached", () => {
    const state = { lastInboundAt: new Date("2025-05-30T06:00:00Z") };
    const atCap = { templatesSentToday: 15, maxTemplatesPerDay: 15 };
    expect(decide("reminder", NOW, state, atCap)).toBe("skip");
  });

  it("skip when closed and the kind has no template", () => {
    const state = { lastInboundAt: new Date("2025-05-30T06:00:00Z") };
    expect(decide("confirm", NOW, state, counters)).toBe("skip");
    expect(decide("answer", NOW, state, counters)).toBe("skip");
  });

  it("treats a never-messaged state as closed", () => {
    const state = { lastInboundAt: null };
    expect(decide("reminder", NOW, state, counters)).toBe("template");
    expect(decide("confirm", NOW, state, counters)).toBe("skip");
  });
});
