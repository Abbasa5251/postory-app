import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Fixture loading + signing for the Zernio webhook suites (§11: webhook
 * processors are tested with recorded payloads — valid, invalid-signature,
 * replayed, out-of-order). Signing mirrors Zernio's contract exactly:
 * HMAC-SHA256 hex over the RAW body bytes (spec v1.0.4).
 */

const FIXTURE_DIR = join(__dirname, "..", "fixtures", "zernio-webhooks");

/** A fixture's raw bytes — the thing the signature actually covers. */
export function loadFixture(name: string): string {
  return readFileSync(join(FIXTURE_DIR, name), "utf8");
}

/** Sign a raw body the way Zernio does (X-Zernio-Signature value). */
export function signBody(rawBody: string, secret: string): string {
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}
