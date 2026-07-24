import { describe, expect, it } from "vitest";
import {
  generatePortalToken,
  hashPortalToken,
} from "@/server/services/portal-token";

/**
 * Portal token primitives (E4). The token is the sole client credential, so:
 * the raw is high-entropy and unique per mint, only the hash is ever stored,
 * and hashing is deterministic (so a lookup by the incoming token matches).
 */
describe("generatePortalToken", () => {
  it("mints a raw token + its matching hash", () => {
    const { raw, hash } = generatePortalToken();
    expect(raw.length).toBeGreaterThan(0);
    expect(hash).toBe(hashPortalToken(raw));
    // The raw is base64url of 32 bytes → 43 chars, no padding.
    expect(raw).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("is unique across mints (CSPRNG, not a counter)", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) seen.add(generatePortalToken().raw);
    expect(seen.size).toBe(200);
  });
});

describe("hashPortalToken", () => {
  it("is deterministic and differs for different inputs", () => {
    expect(hashPortalToken("abc")).toBe(hashPortalToken("abc"));
    expect(hashPortalToken("abc")).not.toBe(hashPortalToken("abd"));
  });

  it("never returns the raw token (only its digest is stored)", () => {
    const { raw, hash } = generatePortalToken();
    expect(hash).not.toBe(raw);
  });
});
