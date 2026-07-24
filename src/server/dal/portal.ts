import "server-only";
import { randomUUID } from "node:crypto";
import { and, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "@/db/db";
import { organization } from "@/db/schemas/auth";
import { portalTokens } from "@/db/schemas/approvals";
import { brands, socialAccounts } from "@/db/schemas/brands";
import { mediaAssets } from "@/db/schemas/media";
import { postVersions, posts } from "@/db/schemas/posts";
import type { Platform } from "@/lib/platforms/config";
import type { PostContent } from "@/lib/validation/posts";
import { parsePostContent } from "@/lib/validation/posts";
import { approveScopeSchema } from "@/lib/validation/portal";
import { NotFoundError, TransitionError } from "@/server/domain/errors";
import { type PostStatus, transition } from "@/server/domain/post-state";
import { generatePortalToken } from "@/server/services/portal-token";
import { buildClientApprovalInsert, nextClientRound } from "./approvals";
import { buildAuditInsert, buildPortalAuditInsert } from "./audit";
import { brandScope, orgScope } from "./scope";
import type { AuthCtx, PortalCtx } from "./types";

/**
 * Client-portal DAL (E4, §13 hotspot — new tenancy-scoped surface). The ONLY
 * data path an external, unauthenticated client reaches. Two kinds of method:
 *
 *  - PortalCtx methods (getPortalPost / portalApprovePost / portalRequestChanges
 *    / getPortalMediaByIds / listPortalSocialAccounts): scoped by the TOKEN — org
 *    + the token's single brand + the token's `postIds` set. A requested post id
 *    is always intersected with `ctx.postIds`, so the token can never reach a
 *    post outside its scope, even in its own brand.
 *
 *  - Token-lifecycle methods (findPortalTokenByHash, issuePortalToken,
 *    revokeClientLink, getClientLinkStatus): the first is the un-scoped bootstrap
 *    that resolves a raw token → PortalCtx; the rest run under an AuthCtx (the
 *    agency's session or the CLIENT_REVIEW-entry system job) and are org-scoped
 *    like any DAL write.
 */

/** Default client-link lifetime. A client shouldn't sit on an approval forever. */
const DEFAULT_EXPIRY_DAYS = 14;

/** The member id to attribute a write to, or null for a system ctx. */
function actorMemberId(ctx: AuthCtx): string | null {
  return ctx.role === "system" ? null : ctx.memberId;
}

/** A jsonb containment predicate: the token's scope.postIds includes `postId`. */
function scopeContainsPost(postId: string) {
  return sql`${portalTokens.scope} @> ${JSON.stringify({ postIds: [postId] })}::jsonb`;
}

export type PortalTokenRow = {
  id: string;
  orgId: string;
  brandId: string;
  capability: string;
  scope: unknown;
  expiresAt: Date;
  revokedAt: Date | null;
};

/**
 * Resolve a raw token's HASH to its row — the ONE deliberately un-org-scoped
 * read in this module (AGENTS.md §6 exception, like getAuthCtx reading the
 * session and dal/org.ts's listOrgIdsForSweep). It CAN'T take a ctx: the token
 * hash *is* the credential that resolves org/brand/scope, so there is no prior
 * tenancy context. Returns the row (incl. expiry/revoked so the caller decides
 * validity) or null. Reachable only from the portal context builder
 * (getPortalCtx) — never a request/action path directly (§13 flagged).
 */
export async function findPortalTokenByHash(
  hash: string,
): Promise<PortalTokenRow | null> {
  const [row] = await db
    .select({
      id: portalTokens.id,
      orgId: portalTokens.orgId,
      brandId: portalTokens.brandId,
      capability: portalTokens.capability,
      scope: portalTokens.scope,
      expiresAt: portalTokens.expiresAt,
      revokedAt: portalTokens.revokedAt,
    })
    .from(portalTokens)
    .where(eq(portalTokens.tokenHash, hash))
    .limit(1);
  return row ?? null;
}

export type PortalPost = {
  id: string;
  brandId: string;
  brandName: string;
  brandLogoUrl: string | null;
  /** The agency (org) display name — the portal header attribution. */
  orgName: string | null;
  content: PostContent | null;
};

/**
 * The post a client is reviewing, token-scoped: org + the token's brand + the
 * id must be in `ctx.postIds` + status must be CLIENT_REVIEW. Returns null (the
 * route 404s) for anything outside that — a post that left CLIENT_REVIEW, or an
 * id the token doesn't scope. Hydrates the current version's content + brand/org
 * branding for the header.
 */
export async function getPortalPost(
  ctx: PortalCtx,
  postId: string,
): Promise<PortalPost | null> {
  // The token can only ever act on the posts in its own scope (§7).
  if (!ctx.postIds.includes(postId)) return null;
  const [row] = await db
    .select({
      id: posts.id,
      brandId: posts.brandId,
      brandName: brands.name,
      brandLogoUrl: brands.logoUrl,
      orgName: organization.name,
      status: posts.status,
      content: postVersions.content,
    })
    .from(posts)
    .innerJoin(
      brands,
      and(eq(brands.orgId, ctx.orgId), eq(brands.id, posts.brandId)),
    )
    .leftJoin(organization, eq(organization.id, ctx.orgId))
    .leftJoin(
      postVersions,
      and(
        eq(postVersions.orgId, ctx.orgId),
        eq(postVersions.id, posts.currentVersionId),
      ),
    )
    .where(
      and(
        eq(posts.orgId, ctx.orgId),
        eq(posts.brandId, ctx.brandId),
        eq(posts.id, postId),
        eq(posts.status, "CLIENT_REVIEW"),
      ),
    )
    .limit(1);
  if (!row) return null;
  return {
    id: row.id,
    brandId: row.brandId,
    brandName: row.brandName,
    brandLogoUrl: row.brandLogoUrl,
    orgName: row.orgName,
    content: row.content == null ? null : parsePostContent(row.content),
  };
}

type PortalPostForTransition = {
  id: string;
  status: PostStatus;
  currentVersionId: string | null;
};

/** Token-scoped fetch of the columns a client transition needs (§7 step 4). */
async function getPortalPostForTransition(
  ctx: PortalCtx,
  postId: string,
): Promise<PortalPostForTransition> {
  if (!ctx.postIds.includes(postId)) throw new NotFoundError("post", postId);
  const [row] = await db
    .select({
      id: posts.id,
      status: posts.status,
      currentVersionId: posts.currentVersionId,
    })
    .from(posts)
    .where(
      and(
        eq(posts.orgId, ctx.orgId),
        eq(posts.brandId, ctx.brandId),
        eq(posts.id, postId),
      ),
    )
    .limit(1);
  if (!row) throw new NotFoundError("post", postId);
  // Cast: the posts_status_check CHECK guarantees a PostStatus token.
  return { ...row, status: row.status as PostStatus };
}

/**
 * Client approves a post (E4, §5): CLIENT_REVIEW → APPROVED. The pure state
 * machine rejects the edge from any other status (TransitionError). Records the
 * client-stage decision bound to the current version + a portal-token audit row,
 * all atomic (dal/audit.ts Case A). Attribution is the token, never a member.
 *
 * §13 hotspot: post state-machine transition + a token-scoped write.
 */
export async function portalApprovePost(
  ctx: PortalCtx,
  input: { postId: string },
): Promise<PortalDecisionResult> {
  return clientDecision(ctx, {
    postId: input.postId,
    action: "client_approve",
    decision: "approved",
    auditAction: "post.client_approve",
  });
}

/**
 * Client requests changes (E4, §5): CLIENT_REVIEW → CHANGES_REQUESTED with a
 * required note (the feedback). Same atomic decision + audit as approve.
 *
 * §13 hotspot: post state-machine transition + a token-scoped write.
 */
export async function portalRequestChanges(
  ctx: PortalCtx,
  input: { postId: string; note: string },
): Promise<PortalDecisionResult> {
  return clientDecision(ctx, {
    postId: input.postId,
    action: "client_request_changes",
    decision: "changes_requested",
    note: input.note,
    auditAction: "post.client_request_changes",
  });
}

export type PortalDecisionResult = {
  id: string;
  status: PostStatus;
  brandId: string;
  /** The version the decision bound to — the notification idempotency key. */
  versionId: string;
};

/** Shared client-decision transition (approve / request-changes differ only in data). */
async function clientDecision(
  ctx: PortalCtx,
  input: {
    postId: string;
    action: "client_approve" | "client_request_changes";
    decision: "approved" | "changes_requested";
    note?: string;
    auditAction: string;
  },
): Promise<PortalDecisionResult> {
  const post = await getPortalPostForTransition(ctx, input.postId);
  if (!post.currentVersionId) {
    // A CLIENT_REVIEW post always has a version; treat the impossible as 404.
    throw new NotFoundError("post_version", input.postId);
  }
  const next = transition(post.status, input.action);
  const round = await nextClientRound(ctx, input.postId);
  const [updated] = await db.batch([
    db
      .update(posts)
      .set({ status: next })
      .where(
        and(
          eq(posts.orgId, ctx.orgId),
          eq(posts.brandId, ctx.brandId),
          eq(posts.id, input.postId),
          // Compare-and-swap on the status we read (§5). The portal is public
          // and double-tap-prone (two devices, a double submit): without this,
          // two racing decisions both read CLIENT_REVIEW and the second's
          // unconditional UPDATE could stamp APPROVED over content the client
          // never saw (a broken §8 invariant). A stale read now matches 0 rows.
          eq(posts.status, post.status),
        ),
      )
      .returning({ id: posts.id }),
    buildClientApprovalInsert(ctx, {
      postId: input.postId,
      postVersionId: post.currentVersionId,
      decision: input.decision,
      round,
      note: input.note,
    }),
    buildPortalAuditInsert(ctx, {
      action: input.auditAction,
      entityType: "post",
      entityId: input.postId,
      metadata: { from: post.status, to: next, round },
    }),
  ]);
  // 0 rows → the post left CLIENT_REVIEW between the read and the write (a raced
  // concurrent decision). Reject the transition rather than report success.
  // (Accepted residual, dal/audit.ts Case A: the sibling approval/audit inserts
  // in this batch still commit — a harmless no-op decision row. Fully
  // serializing needs the deferred unique-constraint migration, Epic E carry-over.)
  if (updated.length === 0) {
    throw new TransitionError("This post is no longer awaiting your review.");
  }
  return {
    id: input.postId,
    status: next,
    brandId: ctx.brandId,
    versionId: post.currentVersionId,
  };
}

export type PortalMediaRow = {
  id: string;
  kind: string;
  r2Key: string;
  mimeType: string | null;
  sizeBytes: number | null;
  width: number | null;
  height: number | null;
  durationSeconds: number | null;
  moderationStatus: string;
};

/**
 * Media by id, scoped to the TOKEN's org + brand (E4). The portal analog of
 * getMediaByIds — but keyed off PortalCtx (no AuthCtx/brand-access notion), so a
 * client can only resolve media in the one brand its token scopes. A missing id
 * is silently dropped (404-shape by omission).
 */
export async function getPortalMediaByIds(
  ctx: PortalCtx,
  ids: string[],
): Promise<PortalMediaRow[]> {
  if (ids.length === 0) return [];
  return db
    .select({
      id: mediaAssets.id,
      kind: mediaAssets.kind,
      r2Key: mediaAssets.r2Key,
      mimeType: mediaAssets.mimeType,
      sizeBytes: mediaAssets.sizeBytes,
      width: mediaAssets.width,
      height: mediaAssets.height,
      durationSeconds: mediaAssets.durationSeconds,
      moderationStatus: mediaAssets.moderationStatus,
    })
    .from(mediaAssets)
    .where(
      and(
        eq(mediaAssets.orgId, ctx.orgId),
        eq(mediaAssets.brandId, ctx.brandId),
        inArray(mediaAssets.id, ids),
      ),
    );
}

export type PortalAccount = {
  platform: Platform;
  handle: string;
  avatarUrl: string | null;
};

/**
 * The token brand's connected accounts (E4) — supplies the per-platform preview
 * identity (handle/avatar) the client sees, exactly like the approvals surface.
 * Token-scoped to org + brand.
 */
export async function listPortalSocialAccounts(
  ctx: PortalCtx,
): Promise<PortalAccount[]> {
  const rows = await db
    .select({
      platform: socialAccounts.platform,
      handle: socialAccounts.handle,
      avatarUrl: socialAccounts.avatarUrl,
    })
    .from(socialAccounts)
    .where(
      and(
        eq(socialAccounts.orgId, ctx.orgId),
        eq(socialAccounts.brandId, ctx.brandId),
      ),
    );
  // Cast: social_accounts_platform_check constrains platform to the 6 launch ids.
  return rows.map((r) => ({ ...r, platform: r.platform as Platform }));
}

/**
 * Issue (or re-issue) the client-approval token for a post (E4, §5 CLIENT_REVIEW
 * entry). Revokes any prior active token for the post first — a resend/refresh
 * always invalidates the old link — then mints a fresh one. The raw token is
 * returned ONCE (for the magic link) and never persisted (only its hash is).
 * Called under a system ctx (the CLIENT_REVIEW-entry job) or the agency's
 * session (resend action). Audited (actor = member/system).
 */
export async function issuePortalToken(
  ctx: AuthCtx,
  input: { brandId: string; postId: string; expiresInDays?: number },
): Promise<{ raw: string; tokenId: string; expiresAt: Date }> {
  // Invalidate prior active tokens for this post (one active link at a time).
  await db
    .update(portalTokens)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(portalTokens.orgId, ctx.orgId),
        eq(portalTokens.brandId, input.brandId),
        eq(portalTokens.capability, "approve"),
        isNull(portalTokens.revokedAt),
        scopeContainsPost(input.postId),
      ),
    );

  const { raw, hash } = generatePortalToken();
  const expiresAt = new Date(
    Date.now() + (input.expiresInDays ?? DEFAULT_EXPIRY_DAYS) * 86_400_000,
  );
  // App-side id so the insert + its audit run in one atomic db.batch (§6.6):
  // a live credential must never exist without an audit row. (dal/audit.ts
  // Case A / dal/comments.ts createComment — the same app-generated-id trick.)
  const tokenId = randomUUID();
  await db.batch([
    db.insert(portalTokens).values({
      id: tokenId,
      orgId: ctx.orgId,
      brandId: input.brandId,
      tokenHash: hash,
      capability: "approve",
      scope: { postIds: [input.postId] },
      expiresAt,
      createdBy: actorMemberId(ctx),
    }),
    buildAuditInsert(ctx, {
      action: "portal_token.issue",
      entityType: "portal_token",
      entityId: tokenId,
      metadata: {
        brandId: input.brandId,
        postId: input.postId,
        capability: "approve",
      },
    }),
  ]);
  return { raw, tokenId, expiresAt };
}

/**
 * Revoke a post's active client link (E4 — the agency "Revoke" control). Marks
 * every active approve-token for the post revoked; atomic with its audit. No-op
 * (0 rows) if there's no active token — still audits the intent.
 */
export async function revokeClientLink(
  ctx: AuthCtx,
  input: { brandId: string; postId: string },
): Promise<{ revoked: number }> {
  const [revoked] = await db.batch([
    db
      .update(portalTokens)
      .set({ revokedAt: new Date() })
      .where(
        and(
          orgScope(ctx, portalTokens),
          eq(portalTokens.brandId, input.brandId),
          eq(portalTokens.capability, "approve"),
          isNull(portalTokens.revokedAt),
          scopeContainsPost(input.postId),
        ),
      )
      .returning({ id: portalTokens.id }),
    buildAuditInsert(ctx, {
      action: "portal_token.revoke",
      entityType: "post",
      entityId: input.postId,
      metadata: { brandId: input.brandId },
    }),
  ]);
  return { revoked: revoked.length };
}

export type ClientLinkStatus = {
  /** An unrevoked, unexpired token exists for the post. */
  active: boolean;
  expiresAt: Date | null;
};

/**
 * Live client-link status for MANY posts in ONE query (E4 — the approvals page
 * shows "Sent to client · expires …" per CLIENT_REVIEW post). Replaces an N+1
 * of per-post reads. Returns a Map keyed by post id containing ONLY posts that
 * currently have an active (unrevoked, unexpired) token; a post absent from the
 * map has no active link. Org-scoped; the newest token wins per post. The scope
 * jsonb is matched with the same `@>` containment predicate as elsewhere, then
 * the post id is read back from the (validated) scope.
 */
export async function listClientLinkStatuses(
  ctx: AuthCtx,
  postIds: string[],
): Promise<Map<string, ClientLinkStatus>> {
  const statuses = new Map<string, ClientLinkStatus>();
  if (postIds.length === 0) return statuses;
  const rows = await db
    .select({ scope: portalTokens.scope, expiresAt: portalTokens.expiresAt })
    .from(portalTokens)
    .where(
      and(
        orgScope(ctx, portalTokens),
        // Defense-in-depth (§6.4), symmetric with getMediaByIds/listPostsForReview:
        // a caller narrowed to specific brands can never see a link for a token
        // outside those brands, even if a stale postId slips into the input.
        brandScope(ctx, portalTokens.brandId),
        eq(portalTokens.capability, "approve"),
        isNull(portalTokens.revokedAt),
        gt(portalTokens.expiresAt, new Date()),
        or(...postIds.map(scopeContainsPost)),
      ),
    )
    .orderBy(desc(portalTokens.createdAt));
  const wanted = new Set(postIds);
  for (const row of rows) {
    const parsed = approveScopeSchema.safeParse(row.scope);
    if (!parsed.success) continue;
    // A token's scope is an array (today one post per token, but the shape
    // allows more) — record every scoped post that was requested, not just the
    // first. Newest first → the first token seen for a post is the current one.
    for (const postId of parsed.data.postIds) {
      if (wanted.has(postId) && !statuses.has(postId)) {
        statuses.set(postId, { active: true, expiresAt: row.expiresAt });
      }
    }
  }
  return statuses;
}
