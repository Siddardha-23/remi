import { describe, it, expect } from "vitest";
import { formatLogLine, createLogger } from "../../src/lib/logger";

describe("formatLogLine", () => {
  it("emits the expected shape", () => {
    const line = formatLogLine({
      correlationId: "cid-1",
      level: "info",
      event: "inbound_received",
      fields: { waMessageId: "wamid.abc" },
    });
    const parsed = JSON.parse(line);
    expect(parsed.correlationId).toBe("cid-1");
    expect(parsed.level).toBe("info");
    expect(parsed.event).toBe("inbound_received");
    expect(parsed.fields.waMessageId).toBe("wamid.abc");
  });

  it("redacts fields whose key matches the secret denylist", () => {
    const line = formatLogLine({
      correlationId: "cid-2",
      level: "debug",
      event: "llm_call",
      fields: {
        GOOGLE_VERTEX_CREDENTIALS_JSON: "super-secret",
        signature: "sha256=deadbeef",
        authorization: "Bearer xyz",
        safe: "keepme",
      },
    });
    const parsed = JSON.parse(line);
    expect(parsed.fields.GOOGLE_VERTEX_CREDENTIALS_JSON).toBe("[redacted]");
    expect(parsed.fields.signature).toBe("[redacted]");
    expect(parsed.fields.authorization).toBe("[redacted]");
    expect(parsed.fields.safe).toBe("keepme");
  });

  it("redacts nested secret keys", () => {
    const line = formatLogLine({
      correlationId: "cid-3",
      level: "warn",
      event: "nested",
      fields: { outer: { WHATSAPP_TOKEN: "t", ok: 1 } },
    });
    const parsed = JSON.parse(line);
    expect(parsed.fields.outer.WHATSAPP_TOKEN).toBe("[redacted]");
    expect(parsed.fields.outer.ok).toBe(1);
  });
});

describe("createLogger", () => {
  it("writes a redacted JSON line to the injected sink (no real I/O)", () => {
    const lines: string[] = [];
    const log = createLogger("tick-42", (line) => lines.push(line), () =>
      "1970-01-01T00:00:00.000Z",
    );
    log.info("tick_start", { qstashToken: "secret-token", count: 3 });
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!);
    expect(parsed.correlationId).toBe("tick-42");
    expect(parsed.level).toBe("info");
    expect(parsed.event).toBe("tick_start");
    expect(parsed.fields.qstashToken).toBe("[redacted]");
    expect(parsed.fields.count).toBe(3);
    expect(parsed.ts).toBe("1970-01-01T00:00:00.000Z");
  });
});
