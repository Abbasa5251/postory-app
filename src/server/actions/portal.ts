"use server";

import {
  clientApproveSchema,
  clientRequestChangesSchema,
  resendClientLinkSchema,
  revokeClientLinkSchema,
} from "@/lib/validation/portal";
import type { MemberCtx, PortalCtx } from "@/server/dal/types";
import { TransitionError } from "@/server/domain/errors";
import {
  portalApprovePost,
  portalRequestChanges,
  revokeClientLink as revokeClientLinkDal,
  type PortalDecisionResult,
} from "@/server/dal/portal";
import { getDraftById } from "@/server/dal/posts";
import { inngest } from "@/server/jobs/client";
import {
  clientReviewEnteredEvent,
  postNotificationEvent,
} from "@/server/jobs/events";
import { log } from "@/server/services/observability";
import { revalidatePostSurfaces } from "./revalidate";
import { withAction } from "./with-action";
import { withPortalAction } from "./with-portal-action";

/**
 * Client-portal server actions (E4). The two client-facing mutations run through
 * `withPortalAction` (no session — the token is the credential); the two
 * agency-facing management actions run through the ordinary `withAction`
 * (post:approve — no permissions.ts change). All portal writes audit inside the
 * DAL (§7).
 */

/**
 * Notify the internal team of a client decision, off the request path (E3 reuse):
 * the post's author gets the "approved" / "changes_requested" email, with a null
 * actor (the client) so the job attributes it to "The client". Best-effort.
 */
async function notifyClientDecision(
  result: PortalDecisionResult,
  ctx: PortalCtx,
  kind: "approved" | "changes_requested",
  note?: string,
): Promise<void> {
  try {
    await inngest.send(
      postNotificationEvent.create(
        {
          kind,
          orgId: ctx.orgId,
          postId: result.id,
          brandId: result.brandId,
          // The client has no member id — the job attributes it to "The client".
          actorMemberId: null,
          note,
        },
        // Stable per (kind, post, version, client stage): a genuine re-decision
        // targets a new version → a new notification; an accidental double-fire
        // of the same client decision is deduped in Inngest's 24h window.
        { id: `notify:${kind}:${result.id}:${result.versionId}:client` },
      ),
    );
  } catch (error) {
    log.error("failed to enqueue client-decision notification", {
      event: "portal.notification.enqueue_failed",
      kind,
      postId: result.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Client approves a post (E4): CLIENT_REVIEW → APPROVED. The DAL runs the §5
 * state machine (rejects any non-CLIENT_REVIEW post) + records the token-stage
 * decision + audit; the token is re-scoped to the post in the DAL.
 *
 * Deliberately does NOT revalidate the agency's surfaces: those pages are all
 * dynamic (`getAuthCtx`) and refetch on their own, and revalidatePath from a
 * portal request would refresh THIS (portal) route — re-running the server page
 * against a post that just left CLIENT_REVIEW → a 404 that clobbers the client's
 * confirmation. The team learns of the decision via the E3 notification below.
 */
export const clientApprovePost = withPortalAction(
  clientApproveSchema,
  "approve",
  async (data, ctx) => {
    const result = await portalApprovePost(ctx, { postId: data.postId });
    await notifyClientDecision(result, ctx, "approved");
    return { status: result.status };
  },
);

/**
 * Client requests changes (E4): CLIENT_REVIEW → CHANGES_REQUESTED with a note.
 * The post returns to the agency's edit loop. No portal-side revalidation (see
 * clientApprovePost).
 */
export const clientRequestChanges = withPortalAction(
  clientRequestChangesSchema,
  "approve",
  async (data, ctx) => {
    const result = await portalRequestChanges(ctx, {
      postId: data.postId,
      note: data.note,
    });
    await notifyClientDecision(result, ctx, "changes_requested", data.note);
    return { status: result.status };
  },
);

/** The brandId of a post the caller can reach (§7 step-4 scoped fetch). */
async function scopedBrandId(ctx: MemberCtx, postId: string): Promise<string> {
  const post = await getDraftById(ctx, postId);
  return post.brandId;
}

/**
 * Agency "resend client link" (E4): re-fire the CLIENT_REVIEW-entry event so the
 * job issues a FRESH token (invalidating the old) and re-emails the client.
 * post:approve gates it.
 *
 * Debounced with a per-minute idempotency bucket (`postId` + current minute):
 * a double-click / retry within the same minute is deduped by Inngest (one
 * token, one email), while a deliberate resend a minute later still runs. This
 * differs from the automatic entry, which dedupes on post+version.
 *
 * Guarded to CLIENT_REVIEW: resending for any other status would mint a live
 * `approve` token and email the client a magic link that just 404s (the portal
 * page + the state machine both require CLIENT_REVIEW). The UI only shows the
 * control for CLIENT_REVIEW posts, but the action is directly invocable (§7).
 */
export const resendClientLink = withAction(
  resendClientLinkSchema,
  "post:approve",
  async (data, ctx) => {
    const post = await getDraftById(ctx, data.postId);
    if (post.status !== "CLIENT_REVIEW") {
      throw new TransitionError("This post isn’t awaiting client review.");
    }
    const minuteBucket = Math.floor(Date.now() / 60_000);
    await inngest.send(
      clientReviewEnteredEvent.create(
        {
          orgId: ctx.orgId,
          brandId: post.brandId,
          postId: data.postId,
        },
        { id: `portal:resend:${data.postId}:${minuteBucket}` },
      ),
    );
    revalidatePostSurfaces(post.brandId);
    return { ok: true };
  },
);

/**
 * Agency "revoke client link" (E4): mark the post's active portal token revoked
 * so the magic link stops working immediately. post:approve gates it; the DAL
 * audits the revoke.
 */
export const revokeClientLink = withAction(
  revokeClientLinkSchema,
  "post:approve",
  async (data, ctx) => {
    const brandId = await scopedBrandId(ctx, data.postId);
    const { revoked } = await revokeClientLinkDal(ctx, {
      brandId,
      postId: data.postId,
    });
    revalidatePostSurfaces(brandId);
    return { revoked };
  },
);
