import "server-only";
import { NonRetriableError } from "inngest";
import { getSystemCtx } from "@/server/auth/context";
import { getPostForSchedule } from "@/server/dal/posts";
import { updatePost, ZernioError } from "@/server/services/zernio";
import { captureError, log } from "@/server/services/observability";
import { inngest } from "../client";
import { postRescheduleRequestedEvent } from "../events";

const JOB_NAME = "post/reschedule.requested";

/**
 * Sync a rescheduled post's new instant to Zernio (F2 calendar drag,
 * ADR-001/ADR-003 — the DB committed first; the PUT runs off the request path).
 *
 * Convergence: the job PUTs the post's CURRENT DB `scheduled_for` read at run
 * time — never the event payload — and per-post concurrency is 1, so the last
 * queued run of any overlapping drags syncs the latest DB state (last-write-
 * wins; a stale duplicate PUT is harmless, a dropped sync is not — which is why
 * the action's event ids are unique per send, not dedupe keys).
 *
 * onFailure = log-and-leave (NO DB revert): a revert could itself create drift
 * when Zernio actually applied the PUT and only the response/retry failed, and
 * §8 says drift is fixed by the reconciliation sweep (F4), not ad-hoc code. The
 * DB stays truthful to the user's intent; dragging again issues a fresh sync.
 *
 * §13 hotspot: a Zernio publishing-path write.
 */
export const reschedulePostJob = inngest.createFunction(
  {
    id: "publishing-reschedule",
    retries: 3,
    concurrency: [
      { key: "event.data.orgId", limit: 5 },
      // Serialize per post: the LAST queued run reads the LATEST DB state and
      // PUTs it last → overlapping drags converge.
      { key: "event.data.postId", limit: 1 },
    ],
    triggers: [postRescheduleRequestedEvent],
    onFailure: async ({ event }) => {
      const d = event.data.event.data;
      log.error("reschedule sync to Zernio failed permanently", {
        event: "post.reschedule.sync_failed",
        orgId: d.orgId,
        postId: d.postId,
        intended: d.scheduledFor,
        previous: d.previousScheduledFor,
      });
      captureError(event.data.error, {
        ctx: getSystemCtx(d.orgId, JOB_NAME),
      });
    },
  },
  async ({ event, step }) => {
    const d = event.data;
    const ctx = getSystemCtx(d.orgId, JOB_NAME);

    // ONE step for read + PUT: a step's result is memoized across retries, so
    // a split read step would replay stale DB values into a retried PUT — a
    // newer drag's already-synced time could be regressed. Re-reading inside
    // the same attempt as the PUT keeps every retry convergent on the CURRENT
    // DB state (paired with the per-post concurrency of 1).
    const result = await step.run("sync-reschedule", async () => {
      const post = await getPostForSchedule(ctx, d.postId);
      // Raced out of SCHEDULED (unschedule/publish start) between enqueue and
      // run — whatever owns the post now owns its Zernio state too.
      if (post.status !== "SCHEDULED" || !post.scheduledFor) {
        return { skip: true as const, reason: "not_scheduled" };
      }
      if (!post.zernioPostId) {
        // The create job hasn't persisted the Zernio id yet. Its own `prepare`
        // reads the DB at run time, so it usually carries the new instant
        // already; a plain (retryable) throw re-checks after the id lands and
        // corrects the created-but-stale sliver. F4's sweep is the backstop if
        // retries exhaust first.
        throw new Error("Zernio post not yet created — retrying.");
      }
      // CURRENT DB values — never the event payload (convergence).
      const scheduledFor = post.scheduledFor.toISOString();
      const timezone = post.scheduledTz ?? d.tz;
      try {
        const updated = await updatePost(post.zernioPostId, {
          scheduledFor,
          timezone,
        });
        return {
          skip: false as const,
          zernioPostId: post.zernioPostId,
          scheduledFor,
          zernioStatus: updated.status ?? null,
        };
      } catch (error) {
        if (
          error instanceof ZernioError &&
          (error.status === 404 || error.status === 400)
        ) {
          // 404: the Zernio post is gone (out-of-band delete) — retrying won't
          // recreate it. 400: not editable (Zernio says it's mid-publish or
          // published). Both are drift, not transience → onFailure now; the F4
          // sweep reconciles.
          throw new NonRetriableError(
            `Zernio reschedule rejected (${error.status ?? "?"})`,
            { cause: error },
          );
        }
        throw error; // network/5xx → Inngest retry (with a fresh read)
      }
    });

    if (result.skip) {
      log.warn("reschedule job skipped", {
        event: "post.reschedule.skipped",
        orgId: d.orgId,
        postId: d.postId,
        reason: result.reason,
      });
      return { synced: false, reason: result.reason };
    }

    log.info("post rescheduled in Zernio", {
      event: "post.reschedule.synced",
      orgId: d.orgId,
      postId: d.postId,
      zernioPostId: result.zernioPostId,
      scheduledFor: result.scheduledFor,
      previousScheduledFor: d.previousScheduledFor,
      zernioStatus: result.zernioStatus,
    });
    return { synced: true, scheduledFor: result.scheduledFor };
  },
);
