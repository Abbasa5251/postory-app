import "server-only";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  lt,
  sql,
} from "drizzle-orm";
import { db } from "@/db/db";
import { member, user } from "@/db/schemas/auth";
import { brands, socialAccounts } from "@/db/schemas/brands";
import { postPlatforms, postVersions, posts } from "@/db/schemas/posts";
import type { Platform } from "@/lib/platforms/config";
import type { PostContent, PublishResult } from "@/lib/validation/posts";
import { parsePostContent } from "@/lib/validation/posts";
import {
  ForbiddenError,
  NotFoundError,
  TransitionError,
} from "@/server/domain/errors";
import {
  assertCanApprove,
  type PostStatus,
  transition,
} from "@/server/domain/post-state";
import { buildApprovalInsert, nextInternalRound } from "./approvals";
import { buildAuditInsert, recordAuditEvent } from "./audit";
import { getBrandById } from "./brands";
import { getMediaByIds } from "./media";
import { getAllowSelfApproval } from "./org-settings";
import { assertBrandAccess, brandScope, orgScope } from "./scope";
import type { AuthCtx } from "./types";

/**
 * Posts DAL (C1 — the composer's persistence). Org-scoped like every module
 * (AGENTS.md §6): ctx first, orgScope in every where-clause, brand access
 * asserted for creators, cross-org reads indistinguishable from not-found.
 *
 * C1 owns only the DRAFT lifecycle — create a draft and edit it while DRAFT.
 * The post-state machine (submit/approve/schedule transitions) is Epic E's
 * src/server/domain/post-state.ts; PUBLISHING/PUBLISHED/FAILED are set only by
 * the Zernio webhook processor + reconciliation sweep (Epic F). No
 * post_platforms rows here — those materialize at schedule time (F1).
 */

/** The member id to attribute a write to, or null for a system ctx. */
function actorMemberId(ctx: AuthCtx): string | null {
  return ctx.role === "system" ? null : ctx.memberId;
}

/**
 * The de-duped union of every platform variant's attached media ids (C4) —
 * written to post_versions.media_ids (the flat logical-ref column D4's
 * orphan-cleanup job reads). Per-platform attachment stays in content.variants;
 * this is the queryable roll-up.
 */
function collectMediaIds(content: PostContent): string[] {
  const ids = new Set<string>();
  for (const variant of Object.values(content.variants)) {
    for (const id of variant?.mediaIds ?? []) ids.add(id);
  }
  return [...ids];
}

/**
 * Tenancy guard for attached media (C4): every referenced media id must be a
 * real asset in THIS org AND belong to THIS post's brand — a hostile client
 * could otherwise plant a foreign / nonexistent id into content.variants
 * mediaIds. Returns the validated (deduped) id set; 404-shapes any that don't
 * resolve. getMediaByIds is org + brand-access scoped; we additionally pin each
 * asset to the post's brand.
 */
async function validatedMediaIds(
  ctx: AuthCtx,
  brandId: string,
  content: PostContent,
): Promise<string[]> {
  const ids = collectMediaIds(content);
  if (ids.length === 0) return ids;
  const found = await getMediaByIds(ctx, ids);
  const valid = new Set(
    found.filter((a) => a.brandId === brandId).map((a) => a.id),
  );
  for (const id of ids) {
    if (!valid.has(id)) throw new NotFoundError("media_asset", id);
  }
  return ids;
}

export type DraftPost = {
  id: string;
  brandId: string;
  status: string;
  currentVersionId: string | null;
  content: PostContent | null;
};

/**
 * One post by id with its current version's content, org+brand-scoped. Throws
 * NotFoundError (404-shape) for nonexistent, cross-org and unassigned-to-creator
 * alike (AGENTS.md §7). Used for the §7 step-4 scoped fetch and to hydrate the
 * composer's edit form.
 */
export async function getDraftById(
  ctx: AuthCtx,
  postId: string,
): Promise<DraftPost> {
  const [row] = await db
    .select({
      id: posts.id,
      brandId: posts.brandId,
      status: posts.status,
      currentVersionId: posts.currentVersionId,
      content: postVersions.content,
    })
    .from(posts)
    .leftJoin(
      postVersions,
      and(
        orgScope(ctx, postVersions),
        eq(postVersions.id, posts.currentVersionId),
      ),
    )
    .where(and(orgScope(ctx, posts), eq(posts.id, postId)))
    .limit(1);
  if (!row) {
    throw new NotFoundError("post", postId);
  }
  // Belt-and-suspenders (§6.4): the org filter already guarantees tenancy, but
  // creators are additionally scoped to assigned brands.
  assertBrandAccess(ctx, row.brandId);
  return {
    ...row,
    content: row.content == null ? null : parsePostContent(row.content),
  };
}

/**
 * Create a new DRAFT post with its first content version (C1). Role is gated
 * upstream by authorize("post:create"); this method owns tenancy + the audit
 * pairing. org_id comes from ctx, never input.
 *
 * Case B (dal/audit.ts): the post/version ids are DB-generated (uuidv7), and
 * the version references the post while the post's current_version_id points
 * back at the version — a mutual dependency that a single db.batch can't
 * express — so the three writes run sequentially, audit last.
 */
export async function createDraft(
  ctx: AuthCtx,
  input: { brandId: string; content: PostContent },
): Promise<{ id: string }> {
  assertBrandAccess(ctx, input.brandId);
  // Reject any attached media that isn't this brand's before persisting refs.
  const mediaIds = await validatedMediaIds(ctx, input.brandId, input.content);

  const [post] = await db
    .insert(posts)
    .values({
      orgId: ctx.orgId,
      brandId: input.brandId,
      status: "DRAFT",
      createdBy: actorMemberId(ctx),
    })
    .returning({ id: posts.id });
  if (!post) throw new Error("post insert returned no row");

  const [version] = await db
    .insert(postVersions)
    .values({
      orgId: ctx.orgId,
      postId: post.id,
      versionNo: 1,
      content: input.content,
      mediaIds,
      createdBy: actorMemberId(ctx),
    })
    .returning({ id: postVersions.id });
  if (!version) throw new Error("post_version insert returned no row");

  await db
    .update(posts)
    .set({ currentVersionId: version.id })
    .where(and(orgScope(ctx, posts), eq(posts.id, post.id)));

  await recordAuditEvent(ctx, {
    action: "post.create",
    entityType: "post",
    entityId: post.id,
    // Diff of what was created (§6.6) — targets only, never the caption bodies.
    metadata: { brandId: input.brandId, targets: input.content.targets },
  });

  return { id: post.id };
}

/**
 * Edit a post's content (C1 + E1 edit-revert). Immutability contract
 * (schema/§5): a post_versions row is never UPDATEd — each save appends a new
 * version and repoints current_version_id.
 *
 * Editable statuses (E1): DRAFT and CHANGES_REQUESTED. Saving a
 * CHANGES_REQUESTED post runs the §5 `edit` transition back to DRAFT (its
 * approval was bound to the now-superseded version). Any other status is
 * rejected — IN_REVIEW/APPROVED/CLIENT_REVIEW are locked in the composer
 * (recall/unschedule flows are later epics), SCHEDULED+ are Epic F's.
 */
export async function updateDraft(
  ctx: AuthCtx,
  input: { postId: string; content: PostContent },
): Promise<{ id: string }> {
  // Scoped fetch (throws 404 for cross-org / unassigned) + status guard.
  const existing = await getDraftById(ctx, input.postId);
  // Cast: the posts_status_check CHECK guarantees status is a PostStatus token.
  const status = existing.status as PostStatus;
  if (status !== "DRAFT" && status !== "CHANGES_REQUESTED") {
    // 403-shape: the post is visible to the caller, the action is just not
    // allowed in this state (only draft / rejected posts are composable).
    throw new ForbiddenError("Only draft posts can be edited here.");
  }
  // §5: an edit reverts to DRAFT (no-op for an already-DRAFT post). The pure
  // machine validates the edge; the DAL persists the resulting status below.
  const nextStatus = transition(status, "edit");
  // Reject any attached media that isn't this brand's before persisting refs.
  const mediaIds = await validatedMediaIds(
    ctx,
    existing.brandId,
    input.content,
  );

  const [latest] = await db
    .select({ versionNo: postVersions.versionNo })
    .from(postVersions)
    .where(
      and(orgScope(ctx, postVersions), eq(postVersions.postId, input.postId)),
    )
    .orderBy(desc(postVersions.versionNo))
    .limit(1);
  const nextVersionNo = (latest?.versionNo ?? 0) + 1;

  const [version] = await db
    .insert(postVersions)
    .values({
      orgId: ctx.orgId,
      postId: input.postId,
      versionNo: nextVersionNo,
      content: input.content,
      mediaIds,
      createdBy: actorMemberId(ctx),
    })
    .returning({ id: postVersions.id });
  if (!version) throw new Error("post_version insert returned no row");

  await db
    .update(posts)
    .set({ currentVersionId: version.id, status: nextStatus })
    .where(and(orgScope(ctx, posts), eq(posts.id, input.postId)));

  await recordAuditEvent(ctx, {
    action: "post.update",
    entityType: "post",
    entityId: input.postId,
    metadata: {
      versionNo: nextVersionNo,
      targets: input.content.targets,
      // Records the §5 revert so the log shows why status changed on an edit.
      revertedToDraft: status === "CHANGES_REQUESTED",
    },
  });

  return { id: input.postId };
}

/**
 * Post columns needed to evaluate a lifecycle transition (E1): status, brand
 * (for access + the client-approval toggle path), the version the decision
 * binds to (§5), and the author (self-approval rule). Scoped fetch — cross-org /
 * unassigned 404s here (AGENTS.md §7 step 4), before any write.
 */
type PostForTransition = {
  id: string;
  brandId: string;
  status: PostStatus;
  currentVersionId: string | null;
  createdBy: string | null;
  scheduledFor: Date | null;
  scheduledTz: string | null;
};

async function getPostForTransition(
  ctx: AuthCtx,
  postId: string,
): Promise<PostForTransition> {
  const [row] = await db
    .select({
      id: posts.id,
      brandId: posts.brandId,
      status: posts.status,
      currentVersionId: posts.currentVersionId,
      createdBy: posts.createdBy,
      scheduledFor: posts.scheduledFor,
      scheduledTz: posts.scheduledTz,
    })
    .from(posts)
    .where(and(orgScope(ctx, posts), eq(posts.id, postId)))
    .limit(1);
  if (!row) throw new NotFoundError("post", postId);
  assertBrandAccess(ctx, row.brandId);
  // Cast: the posts_status_check CHECK guarantees status is a PostStatus token.
  return { ...row, status: row.status as PostStatus };
}

/**
 * Submit a DRAFT for internal review (E1): DRAFT → IN_REVIEW. Atomic status
 * update + audit (dal/audit.ts Case A). Gated upstream by post:create
 * (submit ⊂ create, permissions.ts §7); creators submit their assigned-brand
 * posts.
 */
export async function submitPost(
  ctx: AuthCtx,
  input: { postId: string },
): Promise<{ id: string; status: PostStatus }> {
  const post = await getPostForTransition(ctx, input.postId);
  const next = transition(post.status, "submit");
  const [updated] = await db.batch([
    db
      .update(posts)
      .set({ status: next })
      .where(and(orgScope(ctx, posts), eq(posts.id, input.postId)))
      .returning({ id: posts.id }),
    buildAuditInsert(ctx, {
      action: "post.submit",
      entityType: "post",
      entityId: input.postId,
      metadata: { from: post.status, to: next },
    }),
  ]);
  if (updated.length === 0) throw new NotFoundError("post", input.postId);
  return { id: input.postId, status: next };
}

/**
 * Internal approval (E1): IN_REVIEW → APPROVED, or → CLIENT_REVIEW when the
 * brand requires client sign-off (D2). Records the decision bound to the post's
 * current version (§5), stamps internal_approved_by, and audits — all atomic in
 * one batch. Enforces the §5 "no approving your own post" rule unless the org
 * opted in (org_settings.allow_self_approval). Gated upstream by post:approve.
 *
 * §13 hotspot: post state-machine transition + a scoping-sensitive write.
 */
export async function approvePost(
  ctx: AuthCtx,
  input: { postId: string; note?: string | null },
): Promise<{ id: string; status: PostStatus }> {
  const post = await getPostForTransition(ctx, input.postId);
  if (!post.currentVersionId) {
    // A submitted post always has a version; treat the impossible as not-found.
    throw new NotFoundError("post_version", input.postId);
  }
  const brand = await getBrandById(ctx, post.brandId);
  const allowSelfApproval = await getAllowSelfApproval(ctx);
  assertCanApprove({
    isOwnPost: post.createdBy !== null && post.createdBy === actorMemberId(ctx),
    allowSelfApproval,
  });
  const next = transition(post.status, "approve", {
    requiresClientApproval: brand.requiresClientApproval,
  });
  const round = await nextInternalRound(ctx, input.postId);
  const [updated] = await db.batch([
    db
      .update(posts)
      .set({ status: next, internalApprovedBy: actorMemberId(ctx) })
      .where(and(orgScope(ctx, posts), eq(posts.id, input.postId)))
      .returning({ id: posts.id }),
    buildApprovalInsert(ctx, {
      postId: input.postId,
      postVersionId: post.currentVersionId,
      decision: "approved",
      round,
      note: input.note,
    }),
    buildAuditInsert(ctx, {
      action: "post.approve",
      entityType: "post",
      entityId: input.postId,
      metadata: { from: post.status, to: next, round },
    }),
  ]);
  if (updated.length === 0) throw new NotFoundError("post", input.postId);
  return { id: input.postId, status: next };
}

/**
 * Internal request-changes (E1): IN_REVIEW → CHANGES_REQUESTED with a required
 * note. Records the decision bound to the current version + audits, atomic.
 * Gated upstream by post:approve (request-changes ⊂ approve, permissions.ts §7).
 *
 * §13 hotspot: post state-machine transition + a scoping-sensitive write.
 */
export async function requestChanges(
  ctx: AuthCtx,
  input: { postId: string; note: string },
): Promise<{ id: string; status: PostStatus }> {
  const post = await getPostForTransition(ctx, input.postId);
  if (!post.currentVersionId) {
    throw new NotFoundError("post_version", input.postId);
  }
  const next = transition(post.status, "request_changes");
  const round = await nextInternalRound(ctx, input.postId);
  const [updated] = await db.batch([
    db
      .update(posts)
      .set({ status: next })
      .where(and(orgScope(ctx, posts), eq(posts.id, input.postId)))
      .returning({ id: posts.id }),
    buildApprovalInsert(ctx, {
      postId: input.postId,
      postVersionId: post.currentVersionId,
      decision: "changes_requested",
      round,
      note: input.note,
    }),
    buildAuditInsert(ctx, {
      action: "post.request_changes",
      entityType: "post",
      entityId: input.postId,
      metadata: { from: post.status, to: next, round },
    }),
  ]);
  if (updated.length === 0) throw new NotFoundError("post", input.postId);
  return { id: input.postId, status: next };
}

/**
 * Schedule an APPROVED post (F1): APPROVED → SCHEDULED. Materializes one
 * `post_platforms` row per target account (the "accounts array"), snapshots the
 * UTC `scheduled_for` + the brand IANA `scheduled_tz`, and audits — all atomic
 * (dal/audit.ts Case A). The Zernio post is NOT created here; the schedule
 * action enqueues an Inngest job that creates it and calls `persistZernioPostId`
 * (ADR-003). The state machine blocks a double-schedule (SCHEDULED can't be
 * scheduled again); the composite `post_platforms` FKs prove every account
 * belongs to this post's brand+org, so a foreign account id fails the batch.
 *
 * §13 hotspot: post state-machine transition + a scoping-sensitive write.
 */
export async function schedulePost(
  ctx: AuthCtx,
  input: {
    postId: string;
    scheduledForUtc: Date;
    tz: string;
    socialAccountIds: string[];
  },
): Promise<{ id: string; status: PostStatus }> {
  const post = await getPostForTransition(ctx, input.postId);
  const next = transition(post.status, "schedule");
  if (input.socialAccountIds.length === 0) {
    // The action resolves + validates targets; an empty set is a caller bug.
    throw new NotFoundError("social_account", input.postId);
  }
  const platformRows = input.socialAccountIds.map((socialAccountId) => ({
    // id defaults to uuidv7() (DB-side); not referenced back, so Case A applies.
    orgId: ctx.orgId,
    brandId: post.brandId,
    postId: input.postId,
    socialAccountId,
    publishStatus: "pending" as const,
  }));
  const [updated] = await db.batch([
    db
      .update(posts)
      .set({
        status: next,
        scheduledFor: input.scheduledForUtc,
        scheduledTz: input.tz,
      })
      // Compare-and-swap on the READ status (APPROVED): if a concurrent edit
      // reverted the post to DRAFT (a new, unapproved current version) between
      // the scoped read and this commit, the update matches 0 rows — so we can
      // never stamp SCHEDULED onto (and then publish) content that lost its
      // approval (§8 "no post published without required approvals").
      .where(
        and(
          orgScope(ctx, posts),
          eq(posts.id, input.postId),
          eq(posts.status, post.status),
        ),
      )
      .returning({ id: posts.id }),
    // onConflictDoNothing on post_platforms_post_account_uidx: if the CAS above
    // matches 0 rows (rare TOCTOU) the batch still commits these inserts; the
    // guard keeps a later legitimate re-schedule of the same accounts from
    // hitting a unique violation on stale rows.
    db.insert(postPlatforms).values(platformRows).onConflictDoNothing(),
    buildAuditInsert(ctx, {
      action: "post.schedule",
      entityType: "post",
      entityId: input.postId,
      metadata: {
        from: post.status,
        to: next,
        scheduledFor: input.scheduledForUtc.toISOString(),
        tz: input.tz,
        accounts: input.socialAccountIds.length,
      },
    }),
  ]);
  // 0 rows → the post left APPROVED under us (raced edit/unschedule) — reject as
  // a transition failure rather than a not-found (the post exists).
  if (updated.length === 0) {
    throw new TransitionError(
      "This post changed before it could be scheduled. Refresh and try again.",
    );
  }
  return { id: input.postId, status: next };
}

/**
 * Persist the Zernio post id after the create-post job succeeds (F1). CAS on
 * `status='SCHEDULED'`: if the post was concurrently unscheduled/edited the
 * update matches 0 rows and we DON'T throw (that would spuriously trip the
 * job's onFailure-revert on an already-reverted post) — F4 reconciliation is
 * the backstop for the resulting orphaned Zernio post. Returns whether it
 * applied. System ctx (the job); audited as actor:system.
 */
export async function persistZernioPostId(
  ctx: AuthCtx,
  input: { postId: string; zernioPostId: string },
): Promise<{ applied: boolean }> {
  const [updated] = await db.batch([
    db
      .update(posts)
      .set({ zernioPostId: input.zernioPostId })
      .where(
        and(
          orgScope(ctx, posts),
          eq(posts.id, input.postId),
          eq(posts.status, "SCHEDULED"),
        ),
      )
      .returning({ id: posts.id }),
    buildAuditInsert(ctx, {
      action: "post.zernio_created",
      entityType: "post",
      entityId: input.postId,
      metadata: { zernioPostId: input.zernioPostId },
    }),
  ]);
  return { applied: updated.length > 0 };
}

/**
 * Apply a Zernio publish outcome (F3): SCHEDULED|PUBLISHING → PUBLISHED or
 * FAILED, driven ONLY by the webhook processor (+ the F4 sweep) under a system
 * ctx — §5's webhook-owned edges. Follows the `persistZernioPostId`
 * CAS-with-`{applied}` precedent, NOT the throwing one: webhooks are delivered
 * at-least-once, so a replay/out-of-order delivery must be a recorded no-op,
 * never a job failure (the caller pre-checks `transition()` and treats a
 * TransitionError the same way).
 *
 * Deliberately does NOT touch `scheduled_for`/`scheduled_tz`/`zernio_post_id`
 * (unlike `revertSchedule`): the calendar renders terminal posts by
 * `scheduled_for` (CALENDAR_STATUSES), and the Zernio id must survive for F4
 * reconciliation + F5 retry.
 *
 * Per-platform outcomes land on `post_platforms` (publish_status/publish_error/
 * published_at), each row CAS'd on the pre-terminal statuses AND gated on the
 * post carrying the NEXT status — the F1 "M2" sibling-atomicity fix, applied
 * to this new writer only. The gate must check `status = next`, NOT the read
 * status: db.batch is ONE transaction executing statements sequentially, so by
 * the time the platform updates run, the posts UPDATE (statement 1) has
 * already flipped the row when the CAS applied — a read-status gate would be
 * false on exactly the success path (fable review B1). `status = next` is true
 * iff the CAS applied in THIS transaction: only this per-post-serialized
 * processor (+ the F4 sweep) writes terminal statuses, so an already-`next`
 * post can't be a stranger's write racing us. When the CAS raced (0 rows),
 * the post is in some third state and the platform rows stay untouched. The
 * rolled-up `publish_result` jsonb on the post is the §4 single source the
 * F5/G2 UIs parse back via `publishResultSchema`.
 *
 * §13 hotspot: post state-machine transition + a scoping-sensitive write.
 */
export async function applyPublishOutcome(
  ctx: AuthCtx,
  input: {
    postId: string;
    action: "publish_succeed" | "publish_fail";
    publishResult: PublishResult;
    platformOutcomes: Array<{
      socialAccountId: string;
      status: "published" | "failed";
      publishedUrl?: string | null;
      error?: string | null;
      publishedAt?: Date | null;
    }>;
  },
): Promise<{ applied: boolean; status: PostStatus }> {
  const post = await getPostForTransition(ctx, input.postId);
  // Throws TransitionError on an illegal edge (already terminal / not yet
  // scheduled) — the processor catches it and records the delivery as a no-op.
  const next = transition(post.status, input.action);

  // Gate every sibling statement on the post-level CAS having APPLIED: the
  // posts UPDATE runs first in the same transaction, so the row already reads
  // `next` when (and only when) the CAS matched — a raced transition (e.g. a
  // concurrent unschedule) leaves the post in some other state and the
  // platform rows untouched. See the header comment for why this checks the
  // NEXT status, not the read status.
  const postCasApplied = sql`EXISTS (
    SELECT 1 FROM ${posts}
    WHERE ${posts.id} = ${input.postId}
      AND ${posts.orgId} = ${ctx.orgId}
      AND ${posts.status} = ${next}
  )`;

  const platformUpdates = input.platformOutcomes.map((outcome) =>
    db
      .update(postPlatforms)
      .set({
        publishStatus: outcome.status,
        publishError: outcome.error ?? null,
        publishedAt:
          outcome.status === "published" ? (outcome.publishedAt ?? null) : null,
      })
      .where(
        and(
          orgScope(ctx, postPlatforms),
          eq(postPlatforms.postId, input.postId),
          eq(postPlatforms.socialAccountId, outcome.socialAccountId),
          // Idempotent: only pre-terminal rows move; a replayed delivery
          // can't overwrite an already-recorded outcome.
          inArray(postPlatforms.publishStatus, ["pending", "publishing"]),
          postCasApplied,
        ),
      ),
  );

  const [updated] = await db.batch([
    db
      .update(posts)
      .set({ status: next, publishResult: input.publishResult })
      .where(
        and(
          orgScope(ctx, posts),
          eq(posts.id, input.postId),
          // CAS on the READ status: an out-of-order webhook racing another
          // delivery (or an unschedule) matches 0 rows — recorded no-op.
          eq(posts.status, post.status),
        ),
      )
      .returning({ id: posts.id }),
    ...platformUpdates,
    buildAuditInsert(ctx, {
      action:
        input.action === "publish_succeed"
          ? "post.publish_succeeded"
          : "post.publish_failed",
      entityType: "post",
      entityId: input.postId,
      metadata: {
        from: post.status,
        to: next,
        platforms: input.platformOutcomes.length,
      },
    }),
  ]);
  return { applied: updated.length > 0, status: next };
}

/**
 * Revert a SCHEDULED post to APPROVED (F1): clears `scheduled_for`/
 * `scheduled_tz`/`zernio_post_id` and deletes its `post_platforms` rows, atomic.
 * Shared by TWO paths, distinguished by `auditAction`:
 *   - the create-job onFailure (`post.schedule_reverted`) — Zernio create failed,
 *     so nothing is stuck as SCHEDULED-without-a-Zernio-post;
 *   - the unschedule job (`post.unschedule`) — after the Zernio post is deleted.
 * CAS on `status='SCHEDULED'` (0-row → NotFound; a concurrent revert already ran).
 *
 * §13 hotspot: post state-machine transition + a scoping-sensitive write.
 */
export async function revertSchedule(
  ctx: AuthCtx,
  input: {
    postId: string;
    auditAction?: "post.unschedule" | "post.schedule_reverted";
    /**
     * Unschedule path only: the specific Zernio post the caller deleted. Guards
     * the CAS so an at-least-once redelivery (or a revert racing a re-schedule)
     * can't clear a NEWER Zernio post id from the DB while that newer post stays
     * live in Zernio and publishes. Omitted by the create-onFailure path (no
     * Zernio post was persisted yet).
     */
    expectedZernioPostId?: string;
  },
): Promise<{ id: string; status: PostStatus }> {
  const post = await getPostForTransition(ctx, input.postId);
  const next = transition(post.status, "unschedule");
  const [updated] = await db.batch([
    db
      .update(posts)
      .set({
        status: next,
        scheduledFor: null,
        scheduledTz: null,
        zernioPostId: null,
      })
      .where(
        and(
          orgScope(ctx, posts),
          eq(posts.id, input.postId),
          eq(posts.status, "SCHEDULED"),
          ...(input.expectedZernioPostId
            ? [eq(posts.zernioPostId, input.expectedZernioPostId)]
            : []),
        ),
      )
      .returning({ id: posts.id }),
    db
      .delete(postPlatforms)
      .where(
        and(
          orgScope(ctx, postPlatforms),
          eq(postPlatforms.postId, input.postId),
        ),
      ),
    buildAuditInsert(ctx, {
      action: input.auditAction ?? "post.unschedule",
      entityType: "post",
      entityId: input.postId,
      metadata: { from: post.status, to: next },
    }),
  ]);
  if (updated.length === 0) throw new NotFoundError("post", input.postId);
  return { id: input.postId, status: next };
}

/**
 * Posts awaiting a decision (E2 cross-brand review queue): IN_REVIEW (actionable
 * internally) + CLIENT_REVIEW (read-only "waiting on client" — E4 acts on it).
 * Hydrates each post's current-version content, author name, and brand name for
 * the queue card.
 *
 * Scoping is an explicit brand-id **allowlist** (`filter.brandIds`), not
 * `ctx.brandIds`: the /approvals surface is limited to owner/admin/approver (all
 * `ctx.brandIds === "all"`), and the E2 decision scopes reviewer visibility to
 * the member's `brand_members` assignments regardless of role. The page resolves
 * that allowlist (listBrandIdsForMember) and passes it here; an empty allowlist
 * yields no rows (drizzle `inArray(col, [])` → SQL false). `orgScope` stays as
 * belt-and-suspenders tenancy on top. `filter.brandId` narrows to one selected
 * workspace (validated ⊂ allowlist by the page); `filter.platform` filters by a
 * targeted platform.
 */
export type ReviewPost = {
  id: string;
  brandId: string;
  brandName: string;
  status: PostStatus;
  content: PostContent | null;
  createdAt: Date;
  createdByName: string | null;
};

export type ReviewQueueFilter = {
  /** The reviewer's approvable brands (allowlist). Empty → no results. */
  brandIds: string[];
  /** Optional single-workspace selection (must be within `brandIds`). */
  brandId?: string;
  /** Optional target-platform filter (matched against content.targets). */
  platform?: Platform;
};

export async function listPostsForReview(
  ctx: AuthCtx,
  filter: ReviewQueueFilter,
): Promise<ReviewPost[]> {
  // A selected workspace narrows WITHIN the allowlist; a selection outside it
  // resolves to [] (no rows) rather than replacing the allowlist — the DAL is
  // the visibility boundary (§6), so it never trusts a caller-supplied brandId
  // to widen past the reviewer's assignments even if the page's own check regresses.
  const brandFilter =
    filter.brandId !== undefined
      ? filter.brandIds.includes(filter.brandId)
        ? [filter.brandId]
        : []
      : filter.brandIds;
  const rows = await db
    .select({
      id: posts.id,
      brandId: posts.brandId,
      brandName: brands.name,
      status: posts.status,
      content: postVersions.content,
      createdAt: posts.createdAt,
      createdByName: user.name,
    })
    .from(posts)
    .innerJoin(brands, and(orgScope(ctx, brands), eq(brands.id, posts.brandId)))
    .leftJoin(
      postVersions,
      and(
        orgScope(ctx, postVersions),
        eq(postVersions.id, posts.currentVersionId),
      ),
    )
    .leftJoin(member, eq(member.id, posts.createdBy))
    .leftJoin(user, eq(user.id, member.userId))
    .where(
      and(
        orgScope(ctx, posts),
        inArray(posts.brandId, brandFilter),
        // Defense-in-depth (§6.4), symmetric with listSocialAccountsForBrands:
        // a creator reaching this read-only surface can never see a brand
        // outside their assignments even if a stale id slips into the allowlist.
        brandScope(ctx, posts.brandId),
        inArray(posts.status, ["IN_REVIEW", "CLIENT_REVIEW"]),
      ),
    )
    .orderBy(desc(posts.createdAt));
  return (
    rows
      .map((r) => ({
        id: r.id,
        brandId: r.brandId,
        brandName: r.brandName,
        // Cast: the posts_status_check CHECK guarantees a PostStatus token.
        status: r.status as PostStatus,
        content: r.content == null ? null : parsePostContent(r.content),
        createdAt: r.createdAt,
        createdByName: r.createdByName,
      }))
      // Platform filter in JS (content.targets lives in the parsed JSONB). Applied
      // here so the caller's count/empty-state reflects the filtered set.
      .filter(
        (r) =>
          filter.platform === undefined ||
          (r.content?.targets.includes(filter.platform) ?? false),
      )
  );
}

/**
 * How many posts sit in the reviewer's queue (E2 sidebar badge): IN_REVIEW +
 * CLIENT_REVIEW within the given brand allowlist. Same scoping as
 * listPostsForReview (orgScope + the allowlist + brandScope defense-in-depth);
 * an empty allowlist → 0 (drizzle `inArray(col, [])` → SQL false). A cheap
 * indexed count for the shell — no joins, no content hydration.
 */
export async function countPendingReview(
  ctx: AuthCtx,
  brandIds: string[],
): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)` })
    .from(posts)
    .where(
      and(
        orgScope(ctx, posts),
        inArray(posts.brandId, brandIds),
        brandScope(ctx, posts.brandId),
        inArray(posts.status, ["IN_REVIEW", "CLIENT_REVIEW"]),
      ),
    );
  // count(*) returns a bigint string on the wire — coerce to number.
  return Number(row?.n ?? 0);
}

/**
 * Every post for a brand (F1 per-brand Posts list), org+brand scoped, newest
 * first, ARCHIVED excluded. Hydrates the first caption + target platforms (from
 * the current version's content), status, author name, and `scheduled_for` for
 * the list row. `statuses` optionally narrows to a status-tab set (empty/omitted
 * → all non-archived).
 */
export type BrandPost = {
  id: string;
  status: PostStatus;
  content: PostContent | null;
  scheduledFor: Date | null;
  createdAt: Date;
  createdByName: string | null;
};

export async function listPostsForBrand(
  ctx: AuthCtx,
  brandId: string,
  filter?: { statuses?: PostStatus[] },
): Promise<BrandPost[]> {
  assertBrandAccess(ctx, brandId);
  const statuses = filter?.statuses;
  const rows = await db
    .select({
      id: posts.id,
      status: posts.status,
      content: postVersions.content,
      scheduledFor: posts.scheduledFor,
      createdAt: posts.createdAt,
      createdByName: user.name,
    })
    .from(posts)
    .leftJoin(
      postVersions,
      and(
        orgScope(ctx, postVersions),
        eq(postVersions.id, posts.currentVersionId),
      ),
    )
    .leftJoin(member, eq(member.id, posts.createdBy))
    .leftJoin(user, eq(user.id, member.userId))
    .where(
      and(
        orgScope(ctx, posts),
        eq(posts.brandId, brandId),
        statuses && statuses.length > 0
          ? inArray(posts.status, statuses)
          : sql`${posts.status} <> 'ARCHIVED'`,
      ),
    )
    .orderBy(desc(posts.createdAt));
  return rows.map((r) => ({
    id: r.id,
    // Cast: the posts_status_check CHECK guarantees a PostStatus token.
    status: r.status as PostStatus,
    content: r.content == null ? null : parsePostContent(r.content),
    scheduledFor: r.scheduledFor,
    createdAt: r.createdAt,
    createdByName: r.createdByName,
  }));
}

/**
 * The statuses that carry a meaningful `scheduled_for` and belong on the F2
 * calendar. Today only SCHEDULED occurs in practice; PUBLISHING/PUBLISHED/
 * FAILED are included from day one so F3's webhook-owned statuses render with
 * their PRD-required colors the moment they exist. (F3 constraint: the webhook
 * processor must NOT clear `scheduled_for` when setting terminal statuses.)
 */
export const CALENDAR_STATUSES = [
  "SCHEDULED",
  "PUBLISHING",
  "PUBLISHED",
  "FAILED",
] as const satisfies readonly PostStatus[];

/** ~6 grid weeks + cross-tz padding; anything larger is a caller bug. */
const CALENDAR_MAX_RANGE_MS = 70 * 24 * 60 * 60 * 1000;

export type CalendarPost = {
  id: string;
  brandId: string;
  brandName: string;
  /**
   * The brand's CURRENT IANA zone — the calendar buckets by this (not the
   * `scheduledTz` snapshot) so what the grid shows and what a drag re-derives
   * against the brand's stored tz always agree.
   */
  brandTimezone: string;
  status: PostStatus;
  scheduledFor: Date;
  scheduledTz: string | null;
  content: PostContent | null;
};

export type CalendarFilter = {
  /**
   * Explicit brand-id allowlist (the /calendar page resolves the member's
   * `brand_members` assignments, the E2 visibility rule). Empty → no rows.
   */
  brandIds: string[];
  /** UTC range, start inclusive / end exclusive — the visible grid ± padding. */
  rangeStartUtc: Date;
  rangeEndUtc: Date;
  /** Narrows WITHIN CALENDAR_STATUSES; anything outside is silently dropped. */
  statuses?: PostStatus[];
  /** Optional target-platform filter (matched against content.targets). */
  platform?: Platform;
};

/**
 * Scheduled-ish posts in a UTC range for the F2 calendar, across an explicit
 * brand allowlist (same scoping shape as listPostsForReview: orgScope +
 * allowlist + brandScope defense-in-depth; org-scoped brand join for
 * name/timezone). Rides posts_org_scheduled_idx.
 */
export async function listPostsForCalendar(
  ctx: AuthCtx,
  filter: CalendarFilter,
): Promise<CalendarPost[]> {
  if (filter.rangeEndUtc.getTime() <= filter.rangeStartUtc.getTime()) {
    throw new RangeError("Calendar range end must be after its start.");
  }
  if (
    filter.rangeEndUtc.getTime() - filter.rangeStartUtc.getTime() >
    CALENDAR_MAX_RANGE_MS
  ) {
    throw new RangeError("Calendar range exceeds the maximum span.");
  }
  // A hostile/buggy status list can only narrow, never widen: intersect with
  // CALENDAR_STATUSES (empty intersection → inArray(col, []) → SQL false).
  const statuses = (filter.statuses ?? CALENDAR_STATUSES).filter((s) =>
    (CALENDAR_STATUSES as readonly PostStatus[]).includes(s),
  );
  const rows = await db
    .select({
      id: posts.id,
      brandId: posts.brandId,
      brandName: brands.name,
      brandTimezone: brands.timezone,
      status: posts.status,
      scheduledFor: posts.scheduledFor,
      scheduledTz: posts.scheduledTz,
      content: postVersions.content,
    })
    .from(posts)
    .innerJoin(brands, and(orgScope(ctx, brands), eq(brands.id, posts.brandId)))
    .leftJoin(
      postVersions,
      and(
        orgScope(ctx, postVersions),
        eq(postVersions.id, posts.currentVersionId),
      ),
    )
    .where(
      and(
        orgScope(ctx, posts),
        inArray(posts.brandId, filter.brandIds),
        // Defense-in-depth (§6.4): a creator can never see a brand outside
        // their assignments even if a stale id slips into the allowlist.
        brandScope(ctx, posts.brandId),
        isNotNull(posts.scheduledFor),
        gte(posts.scheduledFor, filter.rangeStartUtc),
        lt(posts.scheduledFor, filter.rangeEndUtc),
        inArray(posts.status, statuses),
      ),
    )
    .orderBy(asc(posts.scheduledFor));
  return (
    rows
      .map((r) => ({
        id: r.id,
        brandId: r.brandId,
        brandName: r.brandName,
        brandTimezone: r.brandTimezone,
        // Cast: the posts_status_check CHECK guarantees a PostStatus token.
        status: r.status as PostStatus,
        // Non-null by the isNotNull predicate above.
        scheduledFor: r.scheduledFor as Date,
        scheduledTz: r.scheduledTz,
        content: r.content == null ? null : parsePostContent(r.content),
      }))
      // Platform filter in JS — content.targets lives in the parsed JSONB
      // (listPostsForReview precedent).
      .filter(
        (r) =>
          filter.platform === undefined ||
          (r.content?.targets.includes(filter.platform) ?? false),
      )
  );
}

/**
 * Reschedule a SCHEDULED post (F2 calendar drag): moves `scheduled_for`/
 * `scheduled_tz` under a CAS on `status='SCHEDULED'`, atomic with its audit
 * row. `post_platforms` rows are NOT touched — the target accounts don't
 * change, only the instant. The Zernio-side PUT runs in the reschedule job
 * (ADR-003), which reads current DB state at run time.
 *
 * §13 hotspot: post state-machine transition + a scoping-sensitive write.
 */
export async function reschedulePost(
  ctx: AuthCtx,
  input: { postId: string; scheduledForUtc: Date; tz: string },
): Promise<{ id: string; status: PostStatus }> {
  const post = await getPostForTransition(ctx, input.postId);
  const next = transition(post.status, "reschedule");
  const [updated] = await db.batch([
    db
      .update(posts)
      .set({
        scheduledFor: input.scheduledForUtc,
        scheduledTz: input.tz,
      })
      // CAS on SCHEDULED: a raced unschedule/edit (or, post-F3, a publish
      // start) between the scoped read and this commit matches 0 rows — a
      // drag can never restamp a schedule onto a post that left SCHEDULED.
      .where(
        and(
          orgScope(ctx, posts),
          eq(posts.id, input.postId),
          eq(posts.status, "SCHEDULED"),
        ),
      )
      .returning({ id: posts.id }),
    buildAuditInsert(ctx, {
      action: "post.reschedule",
      entityType: "post",
      entityId: input.postId,
      metadata: {
        from: post.scheduledFor?.toISOString() ?? null,
        to: input.scheduledForUtc.toISOString(),
        fromTz: post.scheduledTz,
        tz: input.tz,
      },
    }),
  ]);
  // 0 rows → the post left SCHEDULED under us — a transition failure, not a
  // not-found (the post exists; schedulePost precedent).
  if (updated.length === 0) {
    throw new TransitionError(
      "This post changed before it could be rescheduled. Refresh and try again.",
    );
  }
  return { id: input.postId, status: next };
}

/**
 * One post with its current-version content for the F1 schedule flow: the
 * schedule action reads `content.targets` (to resolve the accounts array) and
 * the publish job reads per-platform captions + media ids. Org+brand scoped
 * (cross-org / unassigned 404s like every §7 step-4 fetch); status is typed.
 */
export type SchedulePost = {
  id: string;
  brandId: string;
  status: PostStatus;
  scheduledFor: Date | null;
  scheduledTz: string | null;
  zernioPostId: string | null;
  content: PostContent | null;
};

export async function getPostForSchedule(
  ctx: AuthCtx,
  postId: string,
): Promise<SchedulePost> {
  const [row] = await db
    .select({
      id: posts.id,
      brandId: posts.brandId,
      status: posts.status,
      scheduledFor: posts.scheduledFor,
      scheduledTz: posts.scheduledTz,
      zernioPostId: posts.zernioPostId,
      content: postVersions.content,
    })
    .from(posts)
    .leftJoin(
      postVersions,
      and(
        orgScope(ctx, postVersions),
        eq(postVersions.id, posts.currentVersionId),
      ),
    )
    .where(and(orgScope(ctx, posts), eq(posts.id, postId)))
    .limit(1);
  if (!row) throw new NotFoundError("post", postId);
  assertBrandAccess(ctx, row.brandId);
  return {
    ...row,
    // Cast: the posts_status_check CHECK guarantees status is a PostStatus token.
    status: row.status as PostStatus,
    content: row.content == null ? null : parsePostContent(row.content),
  };
}

/**
 * The materialized publish targets for a scheduled post (F1 publish job): each
 * `post_platforms` row joined to its connected account, yielding the Zernio
 * account id + platform the job needs to build the Zernio `platforms[]` payload.
 * Org-scoped; `brandScope` defense-in-depth. System ctx in the job.
 */
export type PublishTarget = {
  socialAccountId: string;
  zernioAccountId: string;
  platform: Platform;
};

export async function listPostPlatformTargets(
  ctx: AuthCtx,
  postId: string,
): Promise<PublishTarget[]> {
  const rows = await db
    .select({
      socialAccountId: postPlatforms.socialAccountId,
      zernioAccountId: socialAccounts.zernioAccountId,
      platform: socialAccounts.platform,
    })
    .from(postPlatforms)
    .innerJoin(
      socialAccounts,
      and(
        orgScope(ctx, socialAccounts),
        eq(socialAccounts.id, postPlatforms.socialAccountId),
      ),
    )
    .where(
      and(
        orgScope(ctx, postPlatforms),
        eq(postPlatforms.postId, postId),
        brandScope(ctx, postPlatforms.brandId),
      ),
    );
  return rows.map((r) => ({
    socialAccountId: r.socialAccountId,
    zernioAccountId: r.zernioAccountId,
    // Cast: the social_accounts_platform_check CHECK guarantees a Platform.
    platform: r.platform as Platform,
  }));
}
