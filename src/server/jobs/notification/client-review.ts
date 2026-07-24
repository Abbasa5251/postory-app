import "server-only";
import { firstCaption } from "@/lib/validation/posts";
import { env } from "@/lib/env/server";
import { getSystemCtx } from "@/server/auth/context";
import { getBrandById } from "@/server/dal/brands";
import { getActiveOrgName } from "@/server/dal/org";
import { issuePortalToken } from "@/server/dal/portal";
import { getDraftById } from "@/server/dal/posts";
import { sendClientApprovalRequestEmail } from "@/server/services/email/notification-emails";
import { log } from "@/server/services/observability";
import { inngest } from "../client";
import { clientReviewEnteredEvent } from "../events";

const JOB_NAME = "portal/client_review.entered";

/**
 * Client-review entry side-effect (E4, §5). When a post enters CLIENT_REVIEW
 * (internal approval on a `requiresClientApproval` brand) — or the agency
 * resends the link — this issues/refreshes the post's portal token and emails
 * the brand's client contact a magic link. Runs off the request path
 * (§16 / ADR-003) under a per-org system ctx; the payload carries only trusted
 * ids (§6).
 *
 * Token minting + email happen in ONE `step.run` on purpose: the raw token
 * (shown once, never persisted) must never become a step return value — Inngest
 * durably stores step outputs, and a raw magic-link token in that store would
 * defeat the hashed-only storage guarantee (§7). The step returns only a
 * boolean; a retry re-issues (revoking the prior) and re-sends, which is safe.
 */
export const clientReviewJob = inngest.createFunction(
  {
    id: "client-review",
    retries: 2,
    concurrency: { key: "event.data.orgId", limit: 5 },
    triggers: [clientReviewEnteredEvent],
  },
  async ({ event, step }) => {
    const data = event.data;
    const ctx = getSystemCtx(data.orgId, JOB_NAME);

    const prepared = await step.run("prepare", async () => {
      const [brand, post, orgName] = await Promise.all([
        getBrandById(ctx, data.brandId),
        getDraftById(ctx, data.postId),
        getActiveOrgName(ctx),
      ]);
      return {
        status: post.status,
        clientContactEmail: brand.clientContactEmail,
        brandName: brand.name,
        orgName: orgName ?? "Your agency",
        captionExcerpt: firstCaption(post.content),
      };
    });

    // The post may have left CLIENT_REVIEW between the event and this job (a
    // resend racing an edit/archive/decision). Don't mint a live token + email
    // a link that would 404 — skip if it's no longer awaiting the client.
    if (prepared.status !== "CLIENT_REVIEW") {
      log.warn("client-review entry: post no longer awaiting client review", {
        event: "portal.client_review.not_in_review",
        orgId: data.orgId,
        postId: data.postId,
        status: prepared.status,
      });
      return { issued: false, sent: false, reason: "not_in_review" };
    }

    // No client contact on file → nothing to send. The post still parks in
    // CLIENT_REVIEW with a token an agency can resend once a contact is set.
    if (!prepared.clientContactEmail) {
      log.warn("client-review entry: brand has no client contact email", {
        event: "portal.client_review.no_contact",
        orgId: data.orgId,
        postId: data.postId,
      });
      return { issued: false, sent: false, reason: "no_client_contact" };
    }

    const sent = await step.run("issue-token-and-send", async () => {
      // Mint INSIDE the step so the raw token never leaves it (see the header).
      const { raw } = await issuePortalToken(ctx, {
        brandId: data.brandId,
        postId: data.postId,
      });
      const url = `${env.BETTER_AUTH_URL}/portal/approve/${raw}`;
      await sendClientApprovalRequestEmail({
        // Non-null: guarded above.
        to: prepared.clientContactEmail!,
        brandName: prepared.brandName,
        orgName: prepared.orgName,
        captionExcerpt: prepared.captionExcerpt,
        url,
      });
      return true;
    });

    log.info("client-review approval link sent", {
      event: "portal.client_review.sent",
      orgId: data.orgId,
      postId: data.postId,
    });
    return { issued: true, sent };
  },
);
