import "server-only";
import { getRedis, redisConfigured } from "./client";

/**
 * Hand-rolled fixed-window rate limiter on the shared Upstash Redis client (E4).
 * §7 requires portal-token attempts be rate-limited; `@upstash/ratelimit` isn't
 * installed and one external endpoint doesn't warrant a new dependency (§9), so
 * this mirrors better-auth's own `secondaryStorage.increment` approach: INCR a
 * per-key counter, set the window TTL on the first hit.
 *
 * Best-effort by design:
 *  - Redis unconfigured (local dev) → allow everything, exactly like
 *    better-auth's rate limiter (production-gated by the redis client's boot
 *    guard, ADR-011).
 *  - Redis error → fail OPEN. A rate-limiter outage must never lock out
 *    legitimate clients; the 256-bit token entropy is the real defense and this
 *    is defense-in-depth against brute-force/enumeration volume.
 *
 * Returns true when ALLOWED (under the limit), false when the caller should
 * reject (429 / RATE_LIMITED).
 */
export async function checkFixedWindow(
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<boolean> {
  if (!redisConfigured()) return true;
  try {
    const redis = getRedis();
    const count = await redis.incr(key);
    // (Re)assert the TTL with NX on EVERY hit: a first-hit-only EXPIRE that got
    // lost (crash / failed call between INCR and EXPIRE) would leave the key
    // TTL-less forever, so the counter never resets and the IP is locked out
    // permanently. NX is a no-op once a TTL exists, so this stays a fixed window.
    await redis.expire(key, windowSeconds, "NX");
    return count <= limit;
  } catch {
    return true;
  }
}

/**
 * Best-effort client IP from the proxy headers Vercel sets (same header order
 * better-auth's rate limiter trusts, auth.ts). Used only as a rate-limit bucket
 * key — never for authorization. Falls back to a constant so a missing header
 * still buckets (globally) rather than throwing.
 */
export function clientIp(headers: Headers): string {
  return (
    headers.get("x-vercel-forwarded-for") ??
    headers.get("x-real-ip") ??
    headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    "unknown"
  );
}
