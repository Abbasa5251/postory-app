import { createHash, randomBytes } from "node:crypto";
import type { Client } from "pg";
import { withClient } from "./db";

/**
 * E2E seeding for the E4 client portal. The portal is token-based and
 * session-less, so a browser test can drive it directly — but it needs a real
 * CLIENT_REVIEW post with a live portal token in the DB. This helper inserts
 * that graph straight over the Postgres wire (shared plumbing in ./db) and
 * hands back the RAW token for the magic link. Everything hangs off one
 * better-auth `organization` row whose `org_id` FKs are ON DELETE cascade, so
 * teardown is a single delete.
 *
 * Requires the local stack (`npm run stack:up` + `npm run db:migrate`).
 */

// Re-export so existing specs importing the probe from here keep working.
export { canConnect } from "./db";

// MUST match src/server/services/portal-token.ts (sha256 → base64url): the app
// looks the token up by this hash.
export function hashToken(raw: string): string {
  return createHash("sha256").update(raw).digest("base64url");
}

/**
 * Insert an active `approve` portal token scoped to one post (shared by the
 * portal seed below and auth-seed's `seedPortalTokenForPost`). Expiry defaults
 * to one hour out; pass a past date to seed an expired link.
 */
export async function insertPortalToken(
  c: Client,
  opts: {
    orgId: string;
    brandId: string;
    postId: string;
    rawToken: string;
    expiresAt?: Date;
  },
): Promise<void> {
  await c.query(
    `insert into portal_tokens (org_id, brand_id, token_hash, capability, scope, expires_at)
     values ($1, $2, $3, 'approve', $4::jsonb, $5)`,
    [
      opts.orgId,
      opts.brandId,
      hashToken(opts.rawToken),
      JSON.stringify({ postIds: [opts.postId] }),
      opts.expiresAt ?? new Date(Date.now() + 60 * 60 * 1000), // 1 hour
    ],
  );
}

export type PortalSeed = {
  rawToken: string;
  orgId: string;
  brandId: string;
  postId: string;
  /** The seeded post's current status (to assert a client decision landed). */
  getPostStatus: () => Promise<string | null>;
  /** Revoke the seeded token (to test the revoked-link path). */
  revokeToken: () => Promise<void>;
  /** Tear down the whole seeded org (cascade removes brand/post/version/token). */
  cleanup: () => Promise<void>;
};

/**
 * Seed an org → brand (requires_client_approval, client contact) → CLIENT_REVIEW
 * post + version → an active `approve` portal token scoped to that post. Returns
 * the raw token for `/portal/approve/<rawToken>` plus helpers.
 */
export async function seedPortalApproval(opts?: {
  orgName?: string;
  caption?: string;
  /** Override token expiry (e.g. a past date for the expired-link test). */
  expiresAt?: Date;
}): Promise<PortalSeed> {
  const suffix = randomBytes(6).toString("hex");
  const orgId = `e2e_org_${suffix}`;
  const orgName = opts?.orgName ?? "E2E Studio";
  const caption = opts?.caption ?? "E2E portal preview caption";
  const rawToken = randomBytes(32).toString("base64url");
  const content = {
    targets: ["instagram"],
    variants: { instagram: { caption } },
  };
  const expiresAt = opts?.expiresAt ?? new Date(Date.now() + 60 * 60 * 1000); // 1 hour

  const { brandId, postId } = await withClient(async (c) => {
    await c.query(
      "insert into organization (id, name, slug, created_at) values ($1, $2, $3, now())",
      [orgId, orgName, `e2e-${suffix}`],
    );
    const brand = await c.query(
      `insert into brands (org_id, name, slug, requires_client_approval, client_contact_email)
       values ($1, $2, $3, true, $4) returning id`,
      [orgId, "E2E Brand", `e2e-brand-${suffix}`, "client@e2e.test"],
    );
    const brandId: string = brand.rows[0].id;
    const post = await c.query(
      "insert into posts (org_id, brand_id, status) values ($1, $2, 'CLIENT_REVIEW') returning id",
      [orgId, brandId],
    );
    const postId: string = post.rows[0].id;
    const version = await c.query(
      "insert into post_versions (org_id, post_id, version_no, content) values ($1, $2, 1, $3::jsonb) returning id",
      [orgId, postId, JSON.stringify(content)],
    );
    await c.query("update posts set current_version_id = $1 where id = $2", [
      version.rows[0].id,
      postId,
    ]);
    await insertPortalToken(c, { orgId, brandId, postId, rawToken, expiresAt });
    return { brandId, postId };
  });

  return {
    rawToken,
    orgId,
    brandId,
    postId,
    getPostStatus: () =>
      withClient(async (c) => {
        const r = await c.query("select status from posts where id = $1", [
          postId,
        ]);
        return r.rows[0]?.status ?? null;
      }),
    revokeToken: () =>
      withClient(async (c) => {
        await c.query(
          "update portal_tokens set revoked_at = now() where org_id = $1",
          [orgId],
        );
      }),
    cleanup: () =>
      withClient(async (c) => {
        await c.query("delete from organization where id = $1", [orgId]);
      }),
  };
}
