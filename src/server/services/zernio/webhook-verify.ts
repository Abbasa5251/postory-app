import "server-only";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env/server";
import { ZernioError } from "./errors";

/**
 * Zernio webhook signature verification (F3, ADR-006 + §7). Confirmed against
 * the OpenAPI spec v1.0.4: deliveries are signed with HMAC-SHA256 over the raw
 * request body, sent hex-encoded in the `X-Zernio-Signature` header. The route
 * verifies BEFORE any JSON parse — the signature covers the exact bytes on the
 * wire, and a forged delivery must be rejected with zero downstream work.
 */

export const ZERNIO_SIGNATURE_HEADER = "x-zernio-signature";

/** Lazy, like the client's apiKey(): builds/CI/mocked suites never need it. */
function webhookSecret(): string {
  const secret = env.ZERNIO_WEBHOOK_SECRET;
  if (!secret) {
    throw new ZernioError(
      "ZERNIO_WEBHOOK_SECRET is not configured — cannot verify Zernio webhooks.",
      { code: "CONFIG" },
    );
  }
  return secret;
}

/**
 * Constant-time verification of a delivery's signature against the raw body.
 * Returns false for a missing/short/tampered signature — the length guard runs
 * first because timingSafeEqual throws on unequal lengths (oauth-state idiom).
 */
export function verifyZernioSignature(
  rawBody: string,
  signature: string | null,
): boolean {
  if (!signature) return false;
  const expected = createHmac("sha256", webhookSecret())
    .update(rawBody)
    .digest("hex");
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The replay-dedupe key for webhook_events (unique per provider event id,
 * ADR-006). Every documented Zernio payload carries a required top-level `id`
 * ("Stable webhook event ID", spec v1.0.4) — use it verbatim so a redelivery
 * of the same event collides on the unique index. The sha256-of-body fallback
 * only covers a signed-but-undocumented shape with no id: byte-identical
 * redeliveries still dedupe, and distinct events never collide.
 */
export function deriveProviderEventId(
  payloadId: string | undefined,
  rawBody: string,
): string {
  if (payloadId) return payloadId;
  return `sha256:${createHash("sha256").update(rawBody).digest("hex")}`;
}
