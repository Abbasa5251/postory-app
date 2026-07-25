import { randomBytes } from "node:crypto";
import dotenv from "dotenv";
import { Client } from "pg";

/**
 * Shared DB plumbing for E2E seed helpers (AGENTS.md §11): a direct `pg`
 * client over the Postgres wire — the app itself reaches the same DB through
 * the neon-http proxy, and the Playwright runner must never import
 * `src/server/**`.
 *
 * Requires the local stack (`npm run stack:up` + `npm run db:migrate`).
 */

// Playwright doesn't load .env for the test-runner process (only the webServer
// command does), so load it here; fall back to the docker-compose local URL.
dotenv.config({ path: [".env.local", ".env"], quiet: true });

export const DATABASE_URL =
  process.env.DATABASE_URL ??
  "postgres://postory:postory@localhost:5432/postory";

/** Per-test uniqueness for slugs/emails/external ids (fullyParallel-safe). */
export function uniqueSuffix(): string {
  return randomBytes(6).toString("hex");
}

export async function withClient<T>(fn: (c: Client) => Promise<T>): Promise<T> {
  const client = new Client({
    connectionString: DATABASE_URL,
    // Fail fast when the DB is unreachable (pg's default is to wait on the
    // socket indefinitely) so the canConnect probe skips instead of hanging;
    // generous enough not to false-skip on a cold local docker stack.
    connectionTimeoutMillis: 5_000,
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** True if local Postgres is reachable — the E2E suite skips when it isn't. */
export async function canConnect(): Promise<boolean> {
  try {
    await withClient((c) => c.query("select 1"));
    return true;
  } catch {
    return false;
  }
}
