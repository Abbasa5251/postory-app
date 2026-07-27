"use server";

import { revalidatePath } from "next/cache";
import { PLATFORM_CONFIG } from "@/lib/platforms/config";
import { wallTimeToUtc } from "@/lib/timezones";
import {
  approvePostSchema,
  requestChangesSchema,
  reschedulePostSchema,
  saveDraftSchema,
  schedulePostSchema,
  submitPostSchema,
  unschedulePostSchema,
} from "@/lib/validation/posts";
import { listSocialAccounts } from "@/server/dal/accounts";
import { getBrandById } from "@/server/dal/brands";
import {
  approvePost as approvePostDal,
  createDraft,
  getDraftById,
  getPostForSchedule,
  requestChanges as requestChangesDal,
  reschedulePost as reschedulePostDal,
  revertSchedule as revertScheduleDal,
  schedulePost as schedulePostDal,
  submitPost as submitPostDal,
  updateDraft,
} from "@/server/dal/posts";
import type { MemberCtx } from "@/server/dal/types";
import { SchedulingError } from "@/server/domain/errors";
import { inngest } from "@/server/jobs/client";
import {
  clientReviewEnteredEvent,
  postNotificationEvent,
  postRescheduleRequestedEvent,
  postScheduleRequestedEvent,
  postUnscheduleRequestedEvent,
} from "@/server/jobs/events";
import { log } from "@/server/services/observability";
import { revalidatePostSurfaces } from "./revalidate";
import { withAction } from "./with-action";

/**
 * Fire an E3 lifecycle notification (submit/approve/request-changes) off the
 * request path (§16 / ADR-003 — email is a network call, the job sends it). The
 * event carries only trusted ids from the ctx; the job resolves recipients +
 * content from the org-scoped DAL and excludes the actor. Best-effort: a failed
 * enqueue never fails the transition the user already committed — it's logged
 * and swallowed (the notification is a side-effect, not the mutation).
 */
async function notifyTransition(
  ctx: MemberCtx,
  kind: "submitted" | "approved" | "changes_requested",
  post: { id: string; brandId: string; currentVersionId: string | null },
  note?: string,
): Promise<void> {
  try {
    await inngest.send(
      postNotificationEvent.create(
        {
          kind,
          orgId: ctx.orgId,
          postId: post.id,
          brandId: post.brandId,
          actorMemberId: ctx.memberId,
          note,
        },
        // Stable per (kind, post, version): a genuine re-submit after changes
        // targets a NEW version → a new id → a new notification, while an
        // accidental double-fire of the SAME transition is deduped by Inngest's
        // 24h id window. A version-less draft can't be transitioned, so the
        // fallback is unreachable in practice.
        {
          id: `notify:${kind}:${post.id}:${post.currentVersionId ?? "none"}`,
        },
      ),
    );
  } catch (error) {
    log.error("failed to enqueue post notification", {
      event: "post.notification.enqueue_failed",
      kind,
      postId: post.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Fire the CLIENT_REVIEW-entry side-effect (E4, §5) off the request path: when
 * internal approval routes a post to the client (brand.requiresClientApproval),
 * a job issues/refreshes the portal token and emails the client the magic link.
 * Best-effort (a failed enqueue is logged, never fails the committed approval).
 * Idempotent on (post, version): a genuine re-approval targets a new version →
 * a new link + email; an accidental double-fire of the same approval is deduped.
 */
async function notifyClientReviewEntered(
  ctx: MemberCtx,
  post: { id: string; brandId: string; currentVersionId: string | null },
): Promise<void> {
  try {
    await inngest.send(
      clientReviewEnteredEvent.create(
        { orgId: ctx.orgId, brandId: post.brandId, postId: post.id },
        {
          id: `portal:client_review:${post.id}:${post.currentVersionId ?? "none"}`,
        },
      ),
    );
  } catch (error) {
    log.error("failed to enqueue client-review entry", {
      event: "portal.client_review.enqueue_failed",
      postId: post.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Post server actions (C1). Authored through `withAction` (ADR-013 / §7): the
 * wrapper validates, authenticates, and authorizes; the handler owns the scoped
 * DAL calls (which pair their own audit), then revalidates.
 *
 * `post:create` covers create ⊃ edit (permissions.ts §7), so one gate guards
 * both branches. Scheduling/publishing and the approval transitions are later
 * epics — save-draft is an ordinary mutation, not the async ADR-003 workload.
 */
export const saveDraft = withAction(
  saveDraftSchema,
  "post:create",
  async (data, ctx) => {
    // §7 step 4 — scoped fetch: a cross-org / unassigned brand 404s here before
    // any write (the DAL's own org+brand scope is belt-and-suspenders on top).
    await getBrandById(ctx, data.brandId);

    const result = data.postId
      ? // Edit: getDraftById inside updateDraft re-scopes + guards DRAFT status.
        await updateDraft(ctx, { postId: data.postId, content: data.content })
      : await createDraft(ctx, {
          brandId: data.brandId,
          content: data.content,
        });

    revalidatePath(`/brands/${data.brandId}/composer`);
    revalidatePath(`/brands/${data.brandId}/posts`);
    // Minimal data — never raw rows with other-tenant refs (§7).
    return { id: result.id };
  },
);

/**
 * Submit a draft for internal review (E1): DRAFT → IN_REVIEW. `post:create`
 * covers submit (permissions.ts §7). The DAL runs the §5 state machine + audit;
 * the action does the step-4 scoped fetch (which yields the brandId to
 * revalidate) and 404s a cross-org / unassigned post before any write.
 */
export const submitPost = withAction(
  submitPostSchema,
  "post:create",
  async (data, ctx) => {
    const post = await getDraftById(ctx, data.postId);
    const result = await submitPostDal(ctx, { postId: data.postId });
    revalidatePostSurfaces(post.brandId);
    await notifyTransition(ctx, "submitted", post);
    return { id: result.id, status: result.status };
  },
);

/**
 * Internal approval (E1): IN_REVIEW → APPROVED | CLIENT_REVIEW (per the brand's
 * client-approval toggle). `post:approve` gates it; the DAL enforces the §5
 * "no self-approval" rule and records the decision + audit atomically.
 */
export const approvePost = withAction(
  approvePostSchema,
  "post:approve",
  async (data, ctx) => {
    const post = await getDraftById(ctx, data.postId);
    const result = await approvePostDal(ctx, {
      postId: data.postId,
      note: data.note,
    });
    revalidatePostSurfaces(post.brandId);
    // Approved → the post's author is notified; approved-to-client (CLIENT_REVIEW)
    // → the client is emailed a magic link instead (E4). The internal "approved"
    // email would misfire for a client-review routing, so branch on the result.
    if (result.status === "CLIENT_REVIEW") {
      await notifyClientReviewEntered(ctx, post);
    } else {
      await notifyTransition(ctx, "approved", post, data.note);
    }
    return { id: result.id, status: result.status };
  },
);

/**
 * Internal request-changes (E1): IN_REVIEW → CHANGES_REQUESTED with a required
 * note. `post:approve` covers request-changes (permissions.ts §7).
 */
export const requestChanges = withAction(
  requestChangesSchema,
  "post:approve",
  async (data, ctx) => {
    const post = await getDraftById(ctx, data.postId);
    const result = await requestChangesDal(ctx, {
      postId: data.postId,
      note: data.note,
    });
    revalidatePostSurfaces(post.brandId);
    await notifyTransition(ctx, "changes_requested", post, data.note);
    return { id: result.id, status: result.status };
  },
);

/**
 * Schedule an APPROVED post (F1): APPROVED → SCHEDULED. `post:schedule` gates it
 * (owner/admin/approver). The action resolves the wall-clock date/time against
 * the BRAND's timezone (never a client tz, §7), resolves the target platforms'
 * connected accounts (rejecting any target with no account), then commits the
 * transition + materializes post_platforms in the DAL. The Zernio post is
 * created off the request path by the schedule job (ADR-001/ADR-003).
 */
export const schedulePost = withAction(
  schedulePostSchema,
  "post:schedule",
  async (data, ctx) => {
    // §7 step 4 — scoped fetch (cross-org / unassigned 404s here). Yields the
    // brand + the content targets to resolve accounts for.
    const post = await getPostForSchedule(ctx, data.postId);
    const targets = post.content?.targets ?? [];
    if (targets.length === 0) {
      throw new SchedulingError(
        "This post has no target platforms to schedule.",
      );
    }

    const brand = await getBrandById(ctx, post.brandId);
    // The scheduled time is always read in the brand's timezone → UTC (§9).
    const scheduledForUtc = wallTimeToUtc(data.date, data.time, brand.timezone);
    if (scheduledForUtc.getTime() <= Date.now()) {
      throw new SchedulingError("Pick a time in the future.");
    }

    // Resolve the "accounts array": ONE connected account per target platform —
    // the first, matching how the composer/preview attributes a platform to a
    // single account (a brand may hold several accounts of one platform under
    // ADR-009; a per-account picker is future work, so we don't silently
    // fan out to all of them + bill each). A target platform with no connected
    // account can't be scheduled — surface it rather than dropping the platform.
    const accounts = await listSocialAccounts(ctx, post.brandId);
    const connected = accounts.filter((a) => a.status === "connected");
    const socialAccountIds: string[] = [];
    for (const platform of targets) {
      const account = connected.find((a) => a.platform === platform);
      if (!account) {
        throw new SchedulingError(
          `Connect a ${PLATFORM_CONFIG[platform].label} account before scheduling.`,
        );
      }
      socialAccountIds.push(account.id);
    }

    const result = await schedulePostDal(ctx, {
      postId: data.postId,
      scheduledForUtc,
      tz: brand.timezone,
      socialAccountIds,
    });

    revalidatePostSurfaces(post.brandId);
    // Create the Zernio post off the request path (ADR-003). Best-effort enqueue:
    // a failed send never rolls back the committed SCHEDULED transition — the
    // reconciliation sweep (F4) is the backstop for a post that never reached
    // Zernio. Idempotent on the post id (Inngest 24h window).
    try {
      await inngest.send(
        postScheduleRequestedEvent.create(
          { orgId: ctx.orgId, brandId: post.brandId, postId: post.id },
          // Unique per schedule GENERATION (post + this scheduled instant), not
          // just per post: Inngest dedupes an event id for 24h, so a
          // schedule→unschedule→reschedule cycle within a day must not collide
          // with the first schedule's id (that would silently drop the job and
          // strand the post as SCHEDULED with no Zernio post — §8).
          { id: `post:schedule:${post.id}:${scheduledForUtc.getTime()}` },
        ),
      );
    } catch (error) {
      log.error("failed to enqueue schedule job", {
        event: "post.schedule.enqueue_failed",
        postId: post.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return { id: result.id, status: result.status };
  },
);

/**
 * Reschedule a SCHEDULED post (F2 calendar drag): the instant moves, the status
 * doesn't. Same `post:schedule` gate and wall-clock-in-brand-tz contract as
 * schedulePost. The DB commits first (CAS'd in the DAL); the Zernio PUT runs
 * off the request path in the reschedule job, which reads CURRENT DB state at
 * run time so overlapping drags converge.
 */
export const reschedulePost = withAction(
  reschedulePostSchema,
  "post:schedule",
  async (data, ctx) => {
    // §7 step 4 — scoped fetch (cross-org / unassigned 404s here).
    const post = await getPostForSchedule(ctx, data.postId);
    const brand = await getBrandById(ctx, post.brandId);
    // The new time is always read in the brand's timezone → UTC (§9).
    const scheduledForUtc = wallTimeToUtc(data.date, data.time, brand.timezone);
    if (scheduledForUtc.getTime() <= Date.now()) {
      throw new SchedulingError("Pick a time in the future.");
    }
    // No-op drag (dropped back on its own slot): nothing to write, audit, or
    // sync — and the only genuine "duplicate submit" this action can see.
    if (post.scheduledFor?.getTime() === scheduledForUtc.getTime()) {
      return { id: post.id, status: post.status };
    }

    const result = await reschedulePostDal(ctx, {
      postId: data.postId,
      scheduledForUtc,
      tz: brand.timezone,
    });

    revalidatePostSurfaces(post.brandId);
    // Best-effort enqueue: a failed send never rolls back the committed move —
    // F4's sweep is the backstop. The id is deliberately UNIQUE PER SEND (a
    // Date.now() suffix), NOT a dedupe key like post:schedule's: a
    // T1→T2→T1 drag cycle within Inngest's 24h window would collide on
    // `postId:instant` and silently drop the third sync (Zernio stuck at T2
    // while the DB says T1). The job is convergent (PUTs current DB state), so
    // a duplicate run is harmless while a dropped one is drift; the no-op
    // guard above already absorbs true double-fires.
    try {
      await inngest.send(
        postRescheduleRequestedEvent.create(
          {
            orgId: ctx.orgId,
            brandId: post.brandId,
            postId: post.id,
            scheduledFor: scheduledForUtc.toISOString(),
            previousScheduledFor: post.scheduledFor?.toISOString() ?? null,
            tz: brand.timezone,
          },
          {
            id: `post:reschedule:${post.id}:${scheduledForUtc.getTime()}:${Date.now()}`,
          },
        ),
      );
    } catch (error) {
      log.error("failed to enqueue reschedule job", {
        event: "post.reschedule.enqueue_failed",
        postId: post.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return { id: result.id, status: result.status };
  },
);

/**
 * Unschedule a SCHEDULED post (F1): SCHEDULED → APPROVED. `post:schedule` covers
 * unschedule (permissions.ts §7). The action does NOT flip the DB itself — it
 * enqueues a job that deletes the Zernio post FIRST and only then reverts to
 * APPROVED, so a failed delete can't leave a post APPROVED yet still live in
 * Zernio (see the unschedule job). Requires a SCHEDULED post with a Zernio id.
 */
export const unschedulePost = withAction(
  unschedulePostSchema,
  "post:schedule",
  async (data, ctx) => {
    const post = await getPostForSchedule(ctx, data.postId);
    if (post.status !== "SCHEDULED") {
      throw new SchedulingError("This post isn't scheduled.");
    }

    if (!post.zernioPostId) {
      // SCHEDULED but never reached Zernio (the create job is still pending, or
      // its enqueue failed) — there's no Zernio post to delete, so revert
      // locally right here (no network call → no async job). This is the escape
      // hatch out of a stranded-SCHEDULED post until F4's reconciliation lands.
      // The create job re-checks status===SCHEDULED before creating, so if it
      // runs after this revert it simply skips (no orphaned Zernio post).
      const result = await revertScheduleDal(ctx, {
        postId: post.id,
        auditAction: "post.unschedule",
      });
      revalidatePostSurfaces(post.brandId);
      return { id: result.id, status: result.status };
    }

    // Has a Zernio post → delete it FIRST off the request path, then revert
    // (the job enforces that ordering so a failed delete can't leave the post
    // APPROVED while still live in Zernio).
    await inngest.send(
      postUnscheduleRequestedEvent.create(
        {
          orgId: ctx.orgId,
          brandId: post.brandId,
          postId: post.id,
          zernioPostId: post.zernioPostId,
        },
        { id: `post:unschedule:${post.id}:${post.zernioPostId}` },
      ),
    );
    revalidatePostSurfaces(post.brandId);
    return { id: post.id, status: post.status };
  },
);
