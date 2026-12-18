import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import * as schema from "./schema";

/**
 * Connection factory for the postgres-js driver + Drizzle (design §9).
 *
 * This is the ONLY place a real database connection is opened. It is used by
 * the gated integration test and, later, by the service layer — never by
 * `src/core/**`, which stays pure (query functions in `queries.ts` take a db
 * handle as a parameter and do no connecting of their own).
 */

export type Database = PostgresJsDatabase<typeof schema>;

export interface DbConnection {
  db: Database;
  /** Close the underlying postgres-js connection pool. */
  close: () => Promise<void>;
}

/**
 * Open a Drizzle connection from a connection string (defaults to
 * `DATABASE_URL`). Returns the db handle and a `close` to release the pool.
 */
export function createDb(
  connectionString: string | undefined = process.env.DATABASE_URL,
): DbConnection {
  if (connectionString === undefined || connectionString.length === 0) {
    throw new Error("createDb requires a DATABASE_URL connection string");
  }
  const client = postgres(connectionString);
  const db = drizzle(client, { schema });
  return {
    db,
    close: () => client.end(),
  };
}
