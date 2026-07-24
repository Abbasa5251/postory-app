import "server-only";
import { createHash, randomBytes } from "node:crypto";

/**
 * Client-portal token primitives (E4, ADR-008 / AGENTS.md §7). A portal token is
 * the ONLY credential an external client (no account) presents to approve a
 * post — so it must be unguessable and never recoverable from the database.
 *
 * The raw token is 256 bits of CSPRNG randomness, base64url-encoded, and is
 * shown exactly ONCE (inside the emailed magic link). Only its SHA-256 hash is
 * stored (`portal_tokens.token_hash`, unique index): a database read never
 * yields a usable link, so a leaked DB dump can't be replayed against the
 * portal. Lookup is by hash — hash the incoming raw token, then match the
 * column. Modeled on services/zernio/oauth-state.ts (the repo's node:crypto
 * precedent).
 */

/** Raw-token entropy. 32 bytes = 256 bits — guessing is computationally infeasible. */
const TOKEN_BYTES = 32;

/** SHA-256 of the raw token, base64url — what we persist + look up by. */
export function hashPortalToken(raw: string): string {
  return createHash("sha256").update(raw).digest("base64url");
}

/**
 * Mint a fresh portal token: a crypto-random raw value (returned once, for the
 * magic link) and its hash (for storage). The caller persists `hash` and emails
 * `raw` — `raw` is never written anywhere.
 */
export function generatePortalToken(): { raw: string; hash: string } {
  const raw = randomBytes(TOKEN_BYTES).toString("base64url");
  return { raw, hash: hashPortalToken(raw) };
}
