import { createHash, createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * F3 webhook signature verification (§7/§13: verify against the raw body,
 * constant-time). Pure crypto over strings — no network, no DB. The route's
 * ingest behavior on top of this is proven in
 * tests/unit/app/zernio-webhook-route.test.ts with the recorded fixtures.
 */

// t3-env snapshots process.env at import, so stubEnv doesn't reach it; mock the
// env module with a mutable key (the codebase's vi.hoisted pattern).
const { mockEnv } = vi.hoisted(() => ({
  mockEnv: {
    ZERNIO_WEBHOOK_SECRET: "test-webhook-secret" as string | undefined,
  },
}));
vi.mock("@/lib/env/server", () => ({ env: mockEnv }));

import { ZernioError } from "@/server/services/zernio/errors";
import {
  deriveProviderEventId,
  verifyZernioSignature,
} from "@/server/services/zernio/webhook-verify";

const SECRET = "test-webhook-secret";

function sign(rawBody: string, secret = SECRET): string {
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}

beforeEach(() => {
  mockEnv.ZERNIO_WEBHOOK_SECRET = SECRET;
});

describe("verifyZernioSignature", () => {
  const body = JSON.stringify({ id: "evt_1", event: "post.published" });

  it("accepts a valid HMAC-SHA256 hex signature over the raw body", () => {
    expect(verifyZernioSignature(body, sign(body))).toBe(true);
  });

  it("rejects a missing signature", () => {
    expect(verifyZernioSignature(body, null)).toBe(false);
    expect(verifyZernioSignature(body, "")).toBe(false);
  });

  it("rejects a signature computed with a different secret", () => {
    expect(verifyZernioSignature(body, sign(body, "wrong-secret"))).toBe(false);
  });

  it("rejects when the body was tampered with after signing", () => {
    const signature = sign(body);
    const tampered = body.replace("post.published", "post.failed");
    expect(verifyZernioSignature(tampered, signature)).toBe(false);
  });

  it("rejects a wrong-length signature without throwing (timingSafeEqual length guard)", () => {
    expect(verifyZernioSignature(body, "deadbeef")).toBe(false);
  });

  it("the signature covers exact raw bytes — reserialized-but-equivalent JSON fails", () => {
    // Same JSON value, different bytes (key order/whitespace) — must fail,
    // proving the route signs req.text(), not a re-stringified parse.
    const reordered = JSON.stringify({ event: "post.published", id: "evt_1" });
    expect(verifyZernioSignature(reordered, sign(body))).toBe(false);
  });

  it("throws a ZernioError when the secret is unconfigured (lazy, like the api key)", () => {
    mockEnv.ZERNIO_WEBHOOK_SECRET = undefined;
    expect(() => verifyZernioSignature(body, sign(body))).toThrow(ZernioError);
  });
});

describe("deriveProviderEventId", () => {
  it("uses the payload's stable webhook event id verbatim when present", () => {
    expect(deriveProviderEventId("evt_abc", "{}")).toBe("evt_abc");
  });

  it("falls back to a sha256 of the raw body when the id is absent", () => {
    const raw = '{"event":"mystery.event"}';
    const expected = `sha256:${createHash("sha256").update(raw).digest("hex")}`;
    expect(deriveProviderEventId(undefined, raw)).toBe(expected);
    // Deterministic: a byte-identical redelivery derives the same key.
    expect(deriveProviderEventId(undefined, raw)).toBe(expected);
  });

  it("distinct bodies never collide on the fallback", () => {
    expect(deriveProviderEventId(undefined, '{"a":1}')).not.toBe(
      deriveProviderEventId(undefined, '{"a":2}'),
    );
  });
});
