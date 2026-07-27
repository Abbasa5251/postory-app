import "server-only";
import type { PublishResult } from "@/lib/validation/posts";
import { platformFromZernioSlug } from "@/lib/platforms/config";
import { getSystemCtx } from "@/server/auth/context";
import {
  getWebhookEventByProviderId,
  markWebhookEventError,
  markWebhookEventProcessed,
  resolveAccountByZernioAccountId,
  resolvePostByZernioPostId,
} from "@/server/dal/webhook-events";
import {
  applyPublishOutcome,
  listPostPlatformTargets,
} from "@/server/dal/posts";
import { TransitionError } from "@/server/domain/errors";
import {
  zernioAccountDisconnectedWebhookSchema,
  zernioPostWebhookSchema,
  zernioWebhookEnvelopeSchema,
} from "@/server/services/zernio";
import { captureError, log } from "@/server/services/observability";
import { inngest } from "../client";
import {
  accountDisconnectedNotificationEvent,
  postNotificationEvent,
  zernioWebhookReceivedEvent,
} from "../events";

const JOB_NAME = "webhook/zernio.received";

/**
 * Zernio webhook processor (F3, ADR-006): the route verified + persisted the
 * delivery and 200'd; this job owns everything after — resolve the org from
 * the Zernio ids (the dal/webhook-events.ts unscoped seam), apply the §5
 * webhook-owned status edges through the org-scoped DAL under a system ctx,
 * fan out notification events, and stamp the webhook_events lifecycle.
 *
 * Event dispatch:
 *   - post.published / post.failed → applyPublishOutcome (SCHEDULED|PUBLISHING
 *     → PUBLISHED|FAILED under a CAS; a stale/replayed delivery is a recorded
 *     no-op, never a crash) + a post/notification.requested fan-out — sent
 *     ONLY when the transition actually applied.
 *   - post.partial → stored + acked, NO post mutation (founder call: F5 owns
 *     partial-failure semantics; the F4 sweep flags the stuck post meanwhile).
 *   - account.disconnected → account/disconnected.notification fan-out; NO
 *     social_accounts mutation (B3 reconcile owns health, F5 the reconnect UX).
 *   - anything else (webhook.test, post.scheduled, …) → stored + acked.
 *
 * Steps: `apply` (idempotent — the CAS makes a re-run converge) → conditional
 * notify sends → `mark-processed` LAST, so a crash anywhere leaves the row in
 * the unprocessed tail for the F4 sweep instead of silently half-done.
 * onFailure stamps `error` with processed_at left NULL for the same reason.
 *
 * Per-delivery serialization: concurrency 1 on `concurrencyKey` (the Zernio
 * post id for post events) so two deliveries for one post can't interleave.
 *
 * §13 hotspot: webhook processing + publishing-path status writes.
 */

/** The `apply` step's outcome — drives the conditional notify sends. */
type ApplyOutcome =
  | { kind: "skipped"; reason: string }
  | {
      kind: "post";
      applied: boolean;
      notifyKind: "published" | "publish_failed";
      orgId: string;
      brandId: string;
      postId: string;
      platforms: Array<{
        platform: string;
        status: string;
        publishedUrl?: string;
        error?: string;
      }>;
    }
  | {
      kind: "account";
      orgId: string;
      brandId: string;
      socialAccountId: string;
      platform: string;
      handle: string;
      displayName?: string;
      reason?: string;
    };

export const zernioWebhookJob = inngest.createFunction(
  {
    id: "zernio-webhook-process",
    retries: 3,
    concurrency: [{ key: "event.data.concurrencyKey", limit: 1 }],
    triggers: [zernioWebhookReceivedEvent],
    onFailure: async ({ event }) => {
      const d = event.data.event.data;
      log.error("zernio webhook processing failed permanently", {
        event: "webhook.zernio.process_failed",
        providerEventId: d.providerEventId,
        zernioEvent: d.event,
      });
      captureError(event.data.error);
      // Record the failure but leave processed_at NULL — the row stays in the
      // unprocessed tail the F4 sweep scans.
      const row = await getWebhookEventByProviderId(
        "zernio",
        d.providerEventId,
      );
      if (row) {
        const message =
          event.data.error instanceof Error
            ? event.data.error.message
            : String(event.data.error);
        await markWebhookEventError(row.id, message.slice(0, 500));
      }
    },
  },
  async ({ event, step }) => {
    const d = event.data;

    const outcome = await step.run("apply", async (): Promise<ApplyOutcome> => {
      const row = await getWebhookEventByProviderId(
        "zernio",
        d.providerEventId,
      );
      if (!row) {
        // The route inserts before sending — a missing row is a torn ingest.
        log.warn("zernio webhook row missing", {
          event: "webhook.zernio.row_missing",
          providerEventId: d.providerEventId,
        });
        return { kind: "skipped", reason: "row_missing" };
      }
      if (row.processedAt) {
        // Redelivery beyond Inngest's 24h event dedupe — already handled.
        return { kind: "skipped", reason: "already_processed" };
      }

      const envelope = zernioWebhookEnvelopeSchema.parse(row.payload);
      switch (envelope.event) {
        case "post.published":
        case "post.failed":
          return applyPostOutcome(row.id, row.payload);
        case "post.partial": {
          // Founder call: partial semantics are F5's. Store + ack; the post
          // stays as-is (the F4 sweep flags it if it never resolves).
          const parsed = zernioPostWebhookSchema.parse(row.payload);
          const resolved = await resolvePostByZernioPostId(parsed.post.id);
          await markWebhookEventProcessed(row.id, {
            orgId: resolved?.orgId ?? null,
            note: "partial_deferred_f5",
          });
          log.warn("zernio post.partial deferred (F5)", {
            event: "webhook.zernio.partial_deferred",
            providerEventId: d.providerEventId,
            orgId: resolved?.orgId,
            postId: resolved?.postId,
          });
          return { kind: "skipped", reason: "partial_deferred_f5" };
        }
        case "account.disconnected": {
          const parsed = zernioAccountDisconnectedWebhookSchema.parse(
            row.payload,
          );
          const account = await resolveAccountByZernioAccountId(
            parsed.account.accountId,
          );
          if (!account) {
            await markWebhookEventProcessed(row.id, {
              note: "account_not_found",
            });
            return { kind: "skipped", reason: "account_not_found" };
          }
          // Marked processed AFTER the notify send below would be nicer, but
          // the send is a separate memoized step; mark in the final step with
          // the others by returning the resolution here.
          return {
            kind: "account",
            orgId: account.orgId,
            brandId: account.brandId,
            socialAccountId: account.socialAccountId,
            platform: account.platform,
            handle: account.handle,
            ...(parsed.account.displayName
              ? { displayName: parsed.account.displayName }
              : {}),
            ...(parsed.account.reason ? { reason: parsed.account.reason } : {}),
          };
        }
        default:
          // Signed-but-unhandled (webhook.test, post.scheduled, …): ack + keep.
          await markWebhookEventProcessed(row.id, {
            note: `ignored:${envelope.event}`,
          });
          return { kind: "skipped", reason: `ignored:${envelope.event}` };
      }
    });

    if (outcome.kind === "post" && outcome.applied) {
      await step.sendEvent(
        "send-post-notification",
        postNotificationEvent.create({
          kind: outcome.notifyKind,
          orgId: outcome.orgId,
          postId: outcome.postId,
          brandId: outcome.brandId,
          actorMemberId: null,
          platforms: outcome.platforms,
        }),
      );
    }
    if (outcome.kind === "account") {
      await step.sendEvent(
        "send-account-notification",
        accountDisconnectedNotificationEvent.create({
          orgId: outcome.orgId,
          brandId: outcome.brandId,
          socialAccountId: outcome.socialAccountId,
          platform: outcome.platform,
          handle: outcome.handle,
          ...(outcome.displayName ? { displayName: outcome.displayName } : {}),
          ...(outcome.reason ? { reason: outcome.reason } : {}),
        }),
      );
    }

    // Stamp LAST: a crash before this leaves the delivery in the unprocessed
    // tail (F4's scan) instead of processed-but-unnotified.
    if (outcome.kind !== "skipped") {
      await step.run("mark-processed", async () => {
        const row = await getWebhookEventByProviderId(
          "zernio",
          d.providerEventId,
        );
        if (row) {
          await markWebhookEventProcessed(row.id, { orgId: outcome.orgId });
        }
      });
    }

    log.info("zernio webhook processed", {
      event: "webhook.zernio.processed",
      providerEventId: d.providerEventId,
      zernioEvent: d.event,
      outcome: outcome.kind,
      ...(outcome.kind === "post" ? { applied: outcome.applied } : {}),
      ...(outcome.kind === "skipped" ? { reason: outcome.reason } : {}),
    });
    return outcome.kind === "skipped"
      ? { processed: false, reason: outcome.reason }
      : { processed: true, kind: outcome.kind };
  },
);

/**
 * post.published / post.failed → the org-scoped terminal write. Split out for
 * readability; runs INSIDE the `apply` step (idempotent via the DAL CAS).
 */
async function applyPostOutcome(
  rowId: string,
  payload: unknown,
): Promise<ApplyOutcome> {
  const parsed = zernioPostWebhookSchema.parse(payload);
  if (parsed.event === "post.partial") {
    // Routed before this helper; the type just can't prove it.
    throw new Error("post.partial must not reach applyPostOutcome");
  }
  const resolved = await resolvePostByZernioPostId(parsed.post.id);
  if (!resolved) {
    // No post carries this Zernio id — drift (out-of-band create/delete).
    await markWebhookEventProcessed(rowId, { note: "post_not_found" });
    log.warn("zernio webhook for unknown post", {
      event: "webhook.zernio.post_not_found",
      zernioPostId: parsed.post.id,
      zernioEvent: parsed.event,
    });
    return { kind: "skipped", reason: "post_not_found" };
  }

  const ctx = getSystemCtx(resolved.orgId, JOB_NAME);
  const action =
    parsed.event === "post.published" ? "publish_succeed" : "publish_fail";
  const notifyKind =
    parsed.event === "post.published" ? "published" : "publish_failed";

  // Match the delivery's platforms[] to our materialized targets: by Zernio
  // account id (authoritative — present per the v1.0.4 spec), falling back to
  // the platform slug (F1 publishes one account per platform).
  const targets = await listPostPlatformTargets(ctx, resolved.postId);
  const byZernioAccount = new Map(targets.map((t) => [t.zernioAccountId, t]));
  const byPlatform = new Map(targets.map((t) => [t.platform, t]));
  const publishedAt = parsed.post.publishedAt
    ? new Date(parsed.post.publishedAt)
    : new Date(parsed.timestamp);

  const platformOutcomes = [];
  for (const entry of parsed.post.platforms) {
    const slug = platformFromZernioSlug(entry.platform);
    const target =
      (entry.accountId ? byZernioAccount.get(entry.accountId) : undefined) ??
      (slug ? byPlatform.get(slug) : undefined);
    if (!target) {
      log.warn("zernio webhook platform entry matched no target", {
        event: "webhook.zernio.unmatched_platform",
        orgId: resolved.orgId,
        postId: resolved.postId,
        platform: entry.platform,
      });
      continue;
    }
    platformOutcomes.push({
      socialAccountId: target.socialAccountId,
      status:
        entry.status === "published"
          ? ("published" as const)
          : ("failed" as const),
      publishedUrl: entry.publishedUrl ?? null,
      error: entry.error ?? null,
      publishedAt: entry.status === "published" ? publishedAt : null,
    });
  }

  const publishResult: PublishResult = {
    event: parsed.event,
    receivedAt: parsed.timestamp,
    platforms: parsed.post.platforms.map((entry) => ({
      platform: entry.platform,
      status: entry.status,
      ...(entry.publishedUrl ? { publishedUrl: entry.publishedUrl } : {}),
      ...(entry.platformPostId ? { platformPostId: entry.platformPostId } : {}),
      ...(entry.error ? { error: entry.error } : {}),
    })),
  };

  try {
    const result = await applyPublishOutcome(ctx, {
      postId: resolved.postId,
      action,
      publishResult,
      platformOutcomes,
    });
    if (!result.applied) {
      log.warn("zernio publish outcome raced — recorded no-op", {
        event: "webhook.zernio.outcome_raced",
        orgId: resolved.orgId,
        postId: resolved.postId,
        action,
      });
    }
    return {
      kind: "post",
      applied: result.applied,
      notifyKind,
      orgId: resolved.orgId,
      brandId: resolved.brandId,
      postId: resolved.postId,
      platforms: publishResult.platforms.map((p) => ({
        platform: p.platform,
        status: p.status,
        ...(p.publishedUrl ? { publishedUrl: p.publishedUrl } : {}),
        ...(p.error ? { error: p.error } : {}),
      })),
    };
  } catch (error) {
    if (error instanceof TransitionError) {
      // Out-of-order / replayed delivery on an already-terminal post: the §5
      // machine rejects the edge — record and move on, never regress or crash.
      log.warn("zernio publish outcome out-of-order — recorded no-op", {
        event: "webhook.zernio.outcome_stale",
        orgId: resolved.orgId,
        postId: resolved.postId,
        action,
        status: resolved.status,
      });
      await markWebhookEventProcessed(rowId, {
        orgId: resolved.orgId,
        note: "stale_transition",
      });
      return { kind: "skipped", reason: "stale_transition" };
    }
    throw error;
  }
}
