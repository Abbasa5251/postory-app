import { beforeEach, describe, expect, it, vi } from "vitest";
import { getPortalCtx } from "@/server/auth/portal-context";
import { hashPortalToken } from "@/server/services/portal-token";

/**
 * getPortalCtx (E4) — resolves a raw magic-link token to a scoped PortalCtx, or
 * null (the route 404s, revealing nothing, §7). Proves the validity gates:
 * unknown / revoked / expired / wrong-capability / malformed-scope all → null,
 * and a valid 'approve' token yields the token's org/brand/scope (never client
 * input).
 */
const { findPortalTokenByHash } = vi.hoisted(() => ({
  findPortalTokenByHash: vi.fn(),
}));
vi.mock("@/server/dal/portal", () => ({ findPortalTokenByHash }));

const future = () => new Date(Date.now() + 60_000);
const past = () => new Date(Date.now() - 60_000);

// post ids are real uuids (posts.id is uuidV7Pk) — the scope schema validates them.
const POST_UUID = "11111111-1111-4111-8111-111111111111";
const validRow = {
  id: "tok_1",
  orgId: "org_1",
  brandId: "brand_1",
  capability: "approve",
  scope: { postIds: [POST_UUID] },
  expiresAt: future(),
  revokedAt: null as Date | null,
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("getPortalCtx", () => {
  it("resolves a valid approve token to a scoped PortalCtx", async () => {
    findPortalTokenByHash.mockResolvedValue({ ...validRow });
    const ctx = await getPortalCtx("raw-token");
    // Looks up by the HASH, never the raw token.
    expect(findPortalTokenByHash).toHaveBeenCalledWith(
      hashPortalToken("raw-token"),
    );
    expect(ctx).toEqual({
      orgId: "org_1",
      brandId: "brand_1",
      tokenId: "tok_1",
      capability: "approve",
      postIds: [POST_UUID],
    });
  });

  it("returns null (no lookup) for an empty/whitespace token", async () => {
    expect(await getPortalCtx("")).toBeNull();
    expect(await getPortalCtx("   ")).toBeNull();
    expect(await getPortalCtx(undefined)).toBeNull();
    expect(findPortalTokenByHash).not.toHaveBeenCalled();
  });

  it("returns null for an unknown token", async () => {
    findPortalTokenByHash.mockResolvedValue(null);
    expect(await getPortalCtx("x")).toBeNull();
  });

  it("returns null for a revoked token", async () => {
    findPortalTokenByHash.mockResolvedValue({ ...validRow, revokedAt: past() });
    expect(await getPortalCtx("x")).toBeNull();
  });

  it("returns null for an expired token", async () => {
    findPortalTokenByHash.mockResolvedValue({
      ...validRow,
      expiresAt: past(),
    });
    expect(await getPortalCtx("x")).toBeNull();
  });

  it("returns null for an unknown capability", async () => {
    findPortalTokenByHash.mockResolvedValue({
      ...validRow,
      capability: "bogus",
    });
    expect(await getPortalCtx("x")).toBeNull();
  });

  it("returns null when an approve token's scope is malformed", async () => {
    findPortalTokenByHash.mockResolvedValue({ ...validRow, scope: {} });
    expect(await getPortalCtx("x")).toBeNull();
  });
});
