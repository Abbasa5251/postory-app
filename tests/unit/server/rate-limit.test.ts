import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkFixedWindow, clientIp } from "@/server/services/redis/rate-limit";

/**
 * Portal rate limiter (E4). Fixed-window over the shared Upstash client: allow
 * up to `limit` per window, set the TTL on the first hit, and — critically —
 * fail OPEN when Redis is absent (dev) or errors (a limiter outage must never
 * lock out legitimate clients; token entropy is the real defense).
 */

const { redisConfigured, getRedis, incr, expire } = vi.hoisted(() => ({
  redisConfigured: vi.fn(),
  getRedis: vi.fn(),
  incr: vi.fn(),
  expire: vi.fn(),
}));
vi.mock("@/server/services/redis/client", () => ({
  redisConfigured,
  getRedis,
}));

beforeEach(() => {
  vi.clearAllMocks();
  getRedis.mockReturnValue({ incr, expire });
});

describe("checkFixedWindow", () => {
  it("skips (allows) when Redis is unconfigured (dev)", async () => {
    redisConfigured.mockReturnValue(false);
    expect(await checkFixedWindow("k", 5, 60)).toBe(true);
    expect(getRedis).not.toHaveBeenCalled();
  });

  it("asserts the TTL with NX every hit and allows under the limit", async () => {
    redisConfigured.mockReturnValue(true);
    incr.mockResolvedValue(1);
    expect(await checkFixedWindow("portal:load:1.2.3.4", 5, 60)).toBe(true);
    expect(incr).toHaveBeenCalledWith("portal:load:1.2.3.4");
    // NX every hit so a lost first-hit EXPIRE can't leave the key TTL-less
    // forever (it's a server-side no-op once a TTL exists).
    expect(expire).toHaveBeenCalledWith("portal:load:1.2.3.4", 60, "NX");
  });

  it("still (re)asserts the TTL with NX on subsequent hits", async () => {
    redisConfigured.mockReturnValue(true);
    incr.mockResolvedValue(3);
    expect(await checkFixedWindow("k", 5, 60)).toBe(true);
    expect(expire).toHaveBeenCalledWith("k", 60, "NX");
  });

  it("rejects once the count exceeds the limit", async () => {
    redisConfigured.mockReturnValue(true);
    incr.mockResolvedValue(6);
    expect(await checkFixedWindow("k", 5, 60)).toBe(false);
  });

  it("fails open on a Redis error", async () => {
    redisConfigured.mockReturnValue(true);
    incr.mockRejectedValue(new Error("redis down"));
    expect(await checkFixedWindow("k", 5, 60)).toBe(true);
  });
});

describe("clientIp", () => {
  it("prefers the Vercel forwarded header, then falls back", () => {
    expect(clientIp(new Headers({ "x-vercel-forwarded-for": "9.9.9.9" }))).toBe(
      "9.9.9.9",
    );
    expect(clientIp(new Headers({ "x-real-ip": "8.8.8.8" }))).toBe("8.8.8.8");
    expect(
      clientIp(new Headers({ "x-forwarded-for": "1.1.1.1, 2.2.2.2" })),
    ).toBe("1.1.1.1");
    expect(clientIp(new Headers())).toBe("unknown");
  });
});
