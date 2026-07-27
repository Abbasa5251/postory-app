import "server-only";
import * as z from "zod";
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
    // The top-level `error` arg is the real (deserialized) Error;
    // `event.data.error` is inngest's plain serialized {name,message,stack}
    // object, which `instanceof Error` would always fail (fable review M2).
    onFailure: async ({ event, error }) => {
      const d = event.data.event.data;
      log.error("zernio webhook processing failed permanently", {
        event: "webhook.zernio.process_failed",
        providerEventId: d.providerEventId,
        zernioEvent: d.event,
        error: error.message,
      });
      captureError(error);
      // Record the failure but leave processed_at NULL — the row stays in the
      // unprocessed tail the F4 sweep scans.
      const row = await getWebhookEventByProviderId(
        "zernio",
        d.providerEventId,
      );
      if (row) {
        await markWebhookEventError(row.id, error.message.slice(0, 500));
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

      // A signed-but-schema-violating payload (Zernio spec drift) must not
      // hard-fail into retries-exhausted: Zernio already got its 200 (no
      // redelivery), so a poison delivery would strand silently until F4.
      // Record it and move on instead (fable review M1); processed_at stays
      // NULL so the F4 unprocessed-tail scan still surfaces it.
      try {
        return await dispatch(row.id, row.payload, d.providerEventId);
      } catch (error) {
        if (error instanceof z.ZodError) {
          log.error("zernio webhook payload failed schema parse", {
            event: "webhook.zernio.invalid_payload",
            providerEventId: d.providerEventId,
            issues: z.prettifyError(error).slice(0, 300),
          });
          await markWebhookEventError(
            row.id,
            `invalid_payload: ${z.prettifyError(error).slice(0, 400)}`,
          );
          return { kind: "skipped", reason: "invalid_payload" };
        }
        throw error;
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
 * Route a verified, stored delivery to its handler by event type. Runs INSIDE
 * the `apply` step; a ZodError thrown from any parse here is caught by the
 * step's poison-payload guard.
 */
async function dispatch(
  rowId: string,
  payload: unknown,
  providerEventId: string,
): Promise<ApplyOutcome> {
  const envelope = zernioWebhookEnvelopeSchema.parse(payload);
  switch (envelope.event) {
    case "post.published":
    case "post.failed":
      return applyPostOutcome(rowId, payload);
    case "post.partial": {
      // Founder call: partial semantics are F5's. Store + ack; the post
      // stays as-is (the F4 sweep flags it if it never resolves).
      const parsed = zernioPostWebhookSchema.parse(payload);
      const resolved = await resolvePostByZernioPostId(parsed.post.id);
      await markWebhookEventProcessed(rowId, {
        orgId: resolved?.orgId ?? null,
        note: "partial_deferred_f5",
      });
      log.warn("zernio post.partial deferred (F5)", {
        event: "webhook.zernio.partial_deferred",
        providerEventId,
        orgId: resolved?.orgId,
        postId: resolved?.postId,
      });
      return { kind: "skipped", reason: "partial_deferred_f5" };
    }
    case "account.disconnected": {
      const parsed = zernioAccountDisconnectedWebhookSchema.parse(payload);
      const account = await resolveAccountByZernioAccountId(
        parsed.account.accountId,
      );
      if (!account) {
        await markWebhookEventProcessed(rowId, { note: "account_not_found" });
        return { kind: "skipped", reason: "account_not_found" };
      }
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
      await markWebhookEventProcessed(rowId, {
        note: `ignored:${envelope.event}`,
      });
      return { kind: "skipped", reason: `ignored:${envelope.event}` };
  }
}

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
  // Slug fallback is only safe when it's unambiguous: `platforms[].accountId`
  // is spec-optional and a post can span two accounts on ONE platform
  // (ADR-009) — a single-winner platform map would stamp the outcome on an
  // arbitrary row (fable review M3). Group, and fall back only on exactly one.
  const byPlatform = new Map<string, typeof targets>();
  for (const target of targets) {
    byPlatform.set(target.platform, [
      ...(byPlatform.get(target.platform) ?? []),
      target,
    ]);
  }
  // Malformed date-time strings must not become Invalid Date → a DB throw on
  // the poison path (fable review L2); fall back to arrival time.
  const parsedPublishedAt = new Date(
    parsed.post.publishedAt ?? parsed.timestamp,
  );
  const publishedAt = Number.isNaN(parsedPublishedAt.getTime())
    ? new Date()
    : parsedPublishedAt;

  const platformOutcomes = [];
  for (const entry of parsed.post.platforms) {
    const slug = platformFromZernioSlug(entry.platform);
    const slugMatches = slug ? (byPlatform.get(slug) ?? []) : [];
    const target =
      (entry.accountId ? byZernioAccount.get(entry.accountId) : undefined) ??
      (slugMatches.length === 1 ? slugMatches[0] : undefined);
    if (!target) {
      log.warn("zernio webhook platform entry matched no target", {
        event: "webhook.zernio.unmatched_platform",
        orgId: resolved.orgId,
        postId: resolved.postId,
        platform: entry.platform,
        ambiguous: slugMatches.length > 1,
      });
      continue;
    }
    // The entry status is a lenient string (Zernio owns the vocabulary) — map
    // ONLY the two terminal values our publish_status CHECK knows. Collapsing
    // an unknown/transient value (pending/processing/…) into `failed` would
    // stick, because the DAL only moves rows OUT of pending/publishing
    // (CodeRabbit round 1). Skip + warn instead; F4 reconciles stragglers.
    const entryStatus =
      entry.status === "published"
        ? ("published" as const)
        : entry.status === "failed"
          ? ("failed" as const)
          : null;
    if (entryStatus === null) {
      log.warn("zernio webhook platform entry has a non-terminal status", {
        event: "webhook.zernio.nonterminal_platform_status",
        orgId: resolved.orgId,
        postId: resolved.postId,
        platform: entry.platform,
        status: entry.status,
      });
      continue;
    }
    platformOutcomes.push({
      socialAccountId: target.socialAccountId,
      status: entryStatus,
      publishedUrl: entry.publishedUrl ?? null,
      error: entry.error ?? null,
      publishedAt: entryStatus === "published" ? publishedAt : null,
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
