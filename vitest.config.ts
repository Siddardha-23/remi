import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // Mirror the `@/*` -> `./src/*` path alias from tsconfig so route handlers
    // (which use it, matching Next.js conventions) resolve under Vitest too.
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts", "src/**/*.test.ts"],
    // The DB-gated suites (queries, inbound.db, dry-run) all share ONE Postgres
    // and truncate the same tables in `beforeEach`, so they must not run in
    // parallel with each other: concurrent files race on the shared rows. When
    // DATABASE_URL is set we serialize files; the default (no-DB) dev run keeps
    // full file parallelism because the remaining suites are independent.
    fileParallelism: !process.env.DATABASE_URL,
  },
});
