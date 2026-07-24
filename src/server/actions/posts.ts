"use server";

import { revalidatePath } from "next/cache";
import {
  approvePostSchema,
  requestChangesSchema,
  saveDraftSchema,
  submitPostSchema,
} from "@/lib/validation/posts";
import { getBrandById } from "@/server/dal/brands";
import {
  approvePost as approvePostDal,
  createDraft,
  getDraftById,
  requestChanges as requestChangesDal,
  submitPost as submitPostDal,
  updateDraft,
} from "@/server/dal/posts";
import type { MemberCtx } from "@/server/dal/types";
import { inngest } from "@/server/jobs/client";
import {
  clientReviewEnteredEvent,
  postNotificationEvent,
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
