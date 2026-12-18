import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { envSchema } from "../../src/lib/env";

describe(".env.example", () => {
  it("documents every key in the env schema", () => {
    const path = fileURLToPath(
      new URL("../../.env.example", import.meta.url),
    );
    const contents = readFileSync(path, "utf8");
    const declaredKeys = new Set(
      contents
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("#"))
        .map((line) => line.split("=", 1)[0]!.trim()),
    );
    const schemaKeys = Object.keys(envSchema.shape);
    const missing = schemaKeys.filter((k) => !declaredKeys.has(k));
    expect(missing).toEqual([]);
  });
});
