import { createHmac, randomBytes } from "node:crypto";
// node_modules import — allowed; the runner must never import src/server/**.
import { hashPassword } from "better-auth/crypto";
import type { BrowserContext } from "@playwright/test";
import type { Client } from "pg";
import { uniqueSuffix, withClient } from "./db";
import { insertPortalToken } from "./portal-seed";

/**
 * Authenticated-session seeding for E2E (AGENTS.md §11). Dashboard surfaces
 * are session-gated, so specs seed a real better-auth user + session row over
 * the Postgres wire and hand Playwright a signed session cookie — no sign-in
 * traffic (the prod build rate-limits /sign-in/email at 10/60s across ALL
 * parallel workers, which share one IP).
 *
 * Cookie contract (pinned to better-auth 1.7.0-rc.1 / better-call):
 *   value = encodeURIComponent(`${token}.${HMAC-SHA256(token, secret)}`)
 * where the signature is STANDARD base64 (better-call's getSignedCookie
 * requires exactly 44 chars ending in "=" — base64url is rejected), the
 * cookie name is `postory.session_token` (cookiePrefix "postory"; no
 * __Secure- prefix on the http://localhost baseURL), and sessions are looked
 * up in Postgres (`storeSessionInDatabase: true`; Redis absent locally).
 * Every seeded spec's first assertion — "not bounced to /auth/sign-in" — is
 * the canary if a better-auth upgrade changes this format.
 */

export type Platform =
  "instagram" | "facebook" | "tiktok" | "linkedin" | "threads" | "youtube";

export type Role = "owner" | "admin" | "approver" | "creator";

export type SeedAccount = {
  platform: Platform;
  status?: "connected" | "needs_reauth"; // default connected
  handle?: string;
};

export type SeedBrand = {
  name?: string;
  timezone?: string; // default UTC — keeps schedule math deterministic
  requiresClientApproval?: boolean; // default false
  clientContactEmail?: string;
  /** Connected social accounts to create (provisions the brand's Zernio profile). */
  platforms?: (Platform | SeedAccount)[];
  /**
   * brand_members row for the seeded member. Default TRUE: /approvals filters
   * approvable brands through brand_members for EVERY role, owners included.
   */
  assignMember?: boolean;
};

export type PostStatus =
  | "DRAFT"
  | "IN_REVIEW"
  | "CHANGES_REQUESTED"
  | "CLIENT_REVIEW"
  | "APPROVED"
  | "SCHEDULED"
  | "PUBLISHING"
  | "PUBLISHED"
  | "FAILED";

export type SeedPost = {
  brand?: number; // index into brands[], default 0
  status: PostStatus;
  caption?: string;
  targets?: Platform[]; // default ["instagram"]
  /**
   * Attribute the post to the seeded member. Default FALSE (created_by NULL):
   * the approve DAL rejects self-approval when actor === created_by.
   */
  createdByMember?: boolean;
  scheduledFor?: Date; // SCHEDULED only; zernio_post_id stays NULL
  /** SCHEDULED: also insert post_platforms rows for each target's account. */
  withPlatformRows?: boolean;
};

export type ExtraMember = {
  userId: string;
  memberId: string;
  email: string;
  name: string;
  role: Role;
};

export type AuthSeed = {
  orgId: string;
  userId: string;
  memberId: string;
  email: string;
  name: string;
  brandIds: string[];
  postIds: string[];
  /** brandId → platform → social_accounts.id */
  accountIdsByBrand: Record<string, Partial<Record<Platform, string>>>;
  cookie: {
    name: string;
    value: string;
    domain: string;
    path: string;
    httpOnly: boolean;
    secure: boolean;
    sameSite: "Lax";
    expires: number;
  };
  /** Install the session cookie on a Playwright browser context. */
  applyTo: (context: BrowserContext) => Promise<void>;
  getPostStatus: (postId: string) => Promise<string | null>;
  /** Spec-specific readbacks (parameterized; e2e-only, not app code). */
  query: <R extends Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ) => Promise<R[]>;
  /** Seed another user+member in this org (no session). Cleaned up with the seed. */
  addMember: (role: Role, name?: string) => Promise<ExtraMember>;
  /** Tear down the org cascade + every seeded user. */
  cleanup: () => Promise<void>;
};

function requireSecret(): string {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) {
    throw new Error(
      "BETTER_AUTH_SECRET missing — the e2e session seed signs cookies with it (set it in .env/.env.local).",
    );
  }
  return secret;
}

/** better-call signCookieValue: token + "." + HMAC-SHA256 standard base64. */
function signSessionCookie(token: string): string {
  const signature = createHmac("sha256", requireSecret())
    .update(token)
    .digest("base64");
  return encodeURIComponent(`${token}.${signature}`);
}

const SESSION_COOKIE = "postory.session_token";

function contentFor(caption: string, targets: Platform[]) {
  return {
    targets,
    variants: Object.fromEntries(targets.map((p) => [p, { caption }])),
  };
}

/**
 * Seed a signed-in user (email_verified — sign-ins require it) with an org,
 * membership, session, and optionally brands / connected accounts / posts.
 */
export async function seedAuthedOrg(opts?: {
  role?: Role;
  orgName?: string;
  /** false → user + session only, active_organization_id NULL (onboarding). */
  withOrg?: boolean;
  /** Also insert a credential `account` row for UI sign-in specs. */
  password?: string;
  brands?: SeedBrand[];
  posts?: SeedPost[];
}): Promise<AuthSeed> {
  const suffix = uniqueSuffix();
  const role: Role = opts?.role ?? "owner";
  const withOrg = opts?.withOrg ?? true;
  const userId = `e2e_usr_${suffix}`;
  const orgId = `e2e_org_${suffix}`;
  const memberId = `e2e_mem_${suffix}`;
  const sessionId = `e2e_ses_${suffix}`;
  const email = `e2e-${suffix}@example.com`;
  const name = "E2E User";
  const sessionToken = randomBytes(32).toString("base64url");
  const sessionExpires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const passwordHash = opts?.password
    ? await hashPassword(opts.password)
    : null;
  const extraUserIds: string[] = [];

  const { brandIds, postIds, accountIdsByBrand } = await withClient(
    async (c) => {
      // One transaction for the whole graph: a mid-seed failure (bad spec,
      // constraint violation) must not leak partial rows — the caller never
      // receives the seed object, so afterEach cleanup would never run.
      await c.query("begin");
      try {
        const result = await insertSeedGraph(c);
        await c.query("commit");
        return result;
      } catch (error) {
        // Best-effort: a rollback failure (e.g. dropped connection) must not
        // mask the original seeding error.
        await c.query("rollback").catch(() => {});
        throw error;
      }
    },
  );

  async function insertSeedGraph(c: Client) {
    await c.query(
      `insert into "user" (id, name, email, email_verified, created_at, updated_at)
         values ($1, $2, $3, true, now(), now())`,
      [userId, name, email],
    );
    if (passwordHash) {
      await c.query(
        `insert into account (id, account_id, provider_id, user_id, password, created_at, updated_at)
           values ($1, $2, 'credential', $2, $3, now(), now())`,
        [`e2e_acc_${suffix}`, userId, passwordHash],
      );
    }
    if (withOrg) {
      await c.query(
        "insert into organization (id, name, slug, created_at) values ($1, $2, $3, now())",
        [orgId, opts?.orgName ?? "E2E Agency", `e2e-${suffix}`],
      );
      await c.query(
        `insert into member (id, organization_id, user_id, role, created_at)
           values ($1, $2, $3, $4, now())`,
        [memberId, orgId, userId, role],
      );
    }
    await c.query(
      `insert into session (id, expires_at, token, created_at, updated_at, user_id, active_organization_id)
         values ($1, $2, $3, now(), now(), $4, $5)`,
      [sessionId, sessionExpires, sessionToken, userId, withOrg ? orgId : null],
    );

    const brandIds: string[] = [];
    const accountIdsByBrand: Record<
      string,
      Partial<Record<Platform, string>>
    > = {};
    for (const [i, spec] of (opts?.brands ?? []).entries()) {
      const brand = await c.query(
        `insert into brands (org_id, name, slug, timezone, requires_client_approval, client_contact_email)
           values ($1, $2, $3, $4, $5, $6) returning id`,
        [
          orgId,
          spec.name ?? `E2E Brand ${i + 1}`,
          `e2e-brand-${i + 1}-${suffix}`,
          spec.timezone ?? "UTC",
          spec.requiresClientApproval ?? false,
          spec.clientContactEmail ?? "client@e2e.test",
        ],
      );
      const brandId: string = brand.rows[0].id;
      brandIds.push(brandId);
      accountIdsByBrand[brandId] = {};

      if (spec.assignMember ?? true) {
        await c.query(
          "insert into brand_members (org_id, brand_id, member_id) values ($1, $2, $3)",
          [orgId, brandId, memberId],
        );
      }

      const accounts = (spec.platforms ?? []).map((p) =>
        typeof p === "string" ? { platform: p } : p,
      );
      if (accounts.length > 0) {
        // ADR-009 (re-amended): exactly one Zernio profile per brand.
        const profile = await c.query(
          `insert into zernio_profiles (org_id, brand_id, zernio_profile_id)
             values ($1, $2, $3) returning id`,
          [orgId, brandId, `e2e-zp-${i + 1}-${suffix}`],
        );
        for (const account of accounts) {
          const row = await c.query(
            `insert into social_accounts (org_id, brand_id, zernio_profile_id, platform, zernio_account_id, handle, status)
               values ($1, $2, $3, $4, $5, $6, $7) returning id`,
            [
              orgId,
              brandId,
              profile.rows[0].id,
              account.platform,
              `e2e-acct-${i + 1}-${account.platform}-${suffix}`,
              account.handle ?? `e2e.${account.platform}`,
              account.status ?? "connected",
            ],
          );
          accountIdsByBrand[brandId][account.platform] = row.rows[0].id;
        }
      }
    }

    const postIds: string[] = [];
    for (const [i, spec] of (opts?.posts ?? []).entries()) {
      const brandId = brandIds[spec.brand ?? 0];
      if (!brandId) throw new Error(`post ${i}: no seeded brand`);
      const targets = spec.targets ?? ["instagram"];
      const caption = spec.caption ?? `E2E caption ${i + 1} ${suffix}`;
      const post = await c.query(
        `insert into posts (org_id, brand_id, status, created_by, scheduled_for, scheduled_tz)
           values ($1, $2, $3, $4, $5, $6) returning id`,
        [
          orgId,
          brandId,
          spec.status,
          spec.createdByMember ? memberId : null,
          spec.scheduledFor ?? null,
          spec.scheduledFor ? "UTC" : null,
        ],
      );
      const postId: string = post.rows[0].id;
      postIds.push(postId);
      const version = await c.query(
        "insert into post_versions (org_id, post_id, version_no, content) values ($1, $2, 1, $3::jsonb) returning id",
        [orgId, postId, JSON.stringify(contentFor(caption, targets))],
      );
      await c.query("update posts set current_version_id = $1 where id = $2", [
        version.rows[0].id,
        postId,
      ]);
      if (spec.withPlatformRows) {
        for (const platform of targets) {
          const accountId = accountIdsByBrand[brandId]?.[platform];
          if (!accountId) {
            throw new Error(
              `post ${i}: withPlatformRows needs a seeded ${platform} account on the brand`,
            );
          }
          await c.query(
            `insert into post_platforms (org_id, brand_id, post_id, social_account_id)
               values ($1, $2, $3, $4)`,
            [orgId, brandId, postId, accountId],
          );
        }
      }
    }

    return { brandIds, postIds, accountIdsByBrand };
  }

  const cookie = {
    name: SESSION_COOKIE,
    value: signSessionCookie(sessionToken),
    domain: "localhost",
    path: "/",
    httpOnly: true,
    secure: false,
    sameSite: "Lax" as const,
    expires: Math.floor(sessionExpires.getTime() / 1000),
  };

  return {
    orgId,
    userId,
    memberId,
    email,
    name,
    brandIds,
    postIds,
    accountIdsByBrand,
    cookie,
    applyTo: (context) => context.addCookies([cookie]),
    getPostStatus: (postId) =>
      withClient(async (c) => {
        const r = await c.query("select status from posts where id = $1", [
          postId,
        ]);
        return r.rows[0]?.status ?? null;
      }),
    query: (sql, params) =>
      withClient(async (c) => (await c.query(sql, params)).rows),
    addMember: async (memberRole, memberName) => {
      const s = uniqueSuffix();
      const extra: ExtraMember = {
        userId: `e2e_usr_${s}`,
        memberId: `e2e_mem_${s}`,
        email: `e2e-${s}@example.com`,
        name: memberName ?? `E2E ${memberRole} ${s.slice(0, 4)}`,
        role: memberRole,
      };
      await withClient(async (c) => {
        // Same contract as the main seed: both rows or neither — a failed
        // member insert must not leak a user row cleanup can't see.
        await c.query("begin");
        try {
          await c.query(
            `insert into "user" (id, name, email, email_verified, created_at, updated_at)
             values ($1, $2, $3, true, now(), now())`,
            [extra.userId, extra.name, extra.email],
          );
          await c.query(
            `insert into member (id, organization_id, user_id, role, created_at)
             values ($1, $2, $3, $4, now())`,
            [extra.memberId, orgId, extra.userId, memberRole],
          );
          await c.query("commit");
        } catch (error) {
          await c.query("rollback").catch(() => {});
          throw error;
        }
      });
      extraUserIds.push(extra.userId);
      return extra;
    },
    cleanup: () =>
      withClient(async (c) => {
        // Org cascade removes brands/posts/…/members; `user` is not org-scoped,
        // so delete seeded users explicitly (cascades their session/account).
        await c.query("delete from organization where id = $1", [orgId]);
        await c.query('delete from "user" where id = any($1)', [
          [userId, ...extraUserIds],
        ]);
      }),
  };
}

/**
 * Active client-approval portal token for a seeded CLIENT_REVIEW post
 * (agency-side link management specs). Returns the RAW token.
 */
export async function seedPortalTokenForPost(
  orgId: string,
  brandId: string,
  postId: string,
  opts?: { expiresAt?: Date },
): Promise<{ rawToken: string }> {
  const rawToken = randomBytes(32).toString("base64url");
  await withClient((c) =>
    insertPortalToken(c, {
      orgId,
      brandId,
      postId,
      rawToken,
      expiresAt: opts?.expiresAt,
    }),
  );
  return { rawToken };
}
