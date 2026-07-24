import "server-only";
import { getSystemCtx } from "@/server/auth/context";
import { revertSchedule } from "@/server/dal/posts";
import { deletePost } from "@/server/services/zernio";
import { log } from "@/server/services/observability";
import { inngest } from "../client";
import { postUnscheduleRequestedEvent } from "../events";

const JOB_NAME = "post/unschedule.requested";

/**
 * Unschedule a post (F1, §5 SCHEDULED → APPROVED). Runs off the request path
 * (ADR-003) and — unlike the schedule job — DELETES the Zernio post FIRST, then
 * reverts the DB to APPROVED only once the delete confirms.
 *
 * The ordering is deliberate and asymmetric with scheduling: if we flipped the
 * post to APPROVED before Zernio confirmed deletion and the delete then failed
 * permanently, the post would still be live in Zernio and WOULD publish at its
 * scheduled time — the exact opposite of what the user asked. So the transition
 * is gated on a successful (idempotent, 404-swallowing) delete; onFailure leaves
 * the post SCHEDULED and Inngest retries (F4 reconciliation is the backstop).
 *
 * §13 hotspot: a Zernio publishing-path write + a state-machine transition.
 */
export const unschedulePostJob = inngest.createFunction(
  {
    id: "publishing-unschedule",
    retries: 3,
    concurrency: { key: "event.data.orgId", limit: 5 },
    triggers: [postUnscheduleRequestedEvent],
  },
  async ({ event, step }) => {
    const d = event.data;
    const ctx = getSystemCtx(d.orgId, JOB_NAME);

    // Delete first — throws (→ retry) on any non-404 Zernio error so we never
    // proceed to the DB revert while the post might still publish.
    await step.run("delete-zernio-post", () => deletePost(d.zernioPostId));

    const reverted = await step.run("revert-to-approved", async () => {
      try {
        await revertSchedule(ctx, {
          postId: d.postId,
          auditAction: "post.unschedule",
          // Only revert if the post still points at the Zernio post we deleted —
          // an at-least-once redelivery racing a re-schedule must not clear a
          // newer Zernio post that is still live.
          expectedZernioPostId: d.zernioPostId,
        });
        return true;
      } catch (error) {
        // No longer SCHEDULED (a raced revert already ran) — the Zernio post is
        // gone, the DB is already APPROVED; nothing left to do.
        log.warn("unschedule: post already reverted", {
          event: "post.unschedule.revert_noop",
          orgId: d.orgId,
          postId: d.postId,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    });

    log.info("post unscheduled", {
      event: "post.unschedule.done",
      orgId: d.orgId,
      postId: d.postId,
      reverted,
    });
    return { unscheduled: true, reverted };
  },
);
