import "server-only";
import { eventType } from "inngest";
import * as z from "zod";
import { IMAGE_ASPECT_PRESET_IDS } from "@/lib/platforms/config";
import { postPlatformSchema } from "@/lib/validation/posts";

/**
 * Typed event definitions (Inngest v4 `eventType`). Each is used both as a
 * function trigger and for `inngest.send(<event>.create(data))`, so payloads
 * are type-checked at every send site. Generation/publishing events join this
 * file as their epics land (C2, D, F).
 *
 * Schemas must be transform-free (Inngest requires input === output); do the
 * real validation in the action with the app's zod schemas before sending.
 */

/** Wiring check only — no product meaning (see system/health.ping). */
export const healthPingEvent = eventType("system/health.ping");

/**
 * Post notification requested (E3). Emitted after a DB write by the post
 * transition actions (submit/approve/request-changes) and the comment action
 * (mention), because email is a network call that must run in a job, not a
 * request handler (§16 / ADR-003). The job resolves recipients + email content
 * from the DAL under a system ctx — payload fields are server-derived/trusted
 * (orgId/postId/brandId/actorMemberId from the ctx, ids validated in the DAL),
 * never raw client input.
 *
 * `kind` picks the recipients + template: submitted → the org's reviewers;
 * approved / changes_requested → the post author; mention → the mentioned
 * members; published / publish_failed (F3, sent by the webhook processor) →
 * the post author + internal approver + org owners/admins, each filtered by
 * their own notification_preferences toggle. The actor is excluded from their
 * own event in the job (publish events are system-originated: actor null).
 */
export const postNotificationEvent = eventType("post/notification.requested", {
  schema: z.object({
    kind: z.enum([
      "submitted",
      "approved",
      "changes_requested",
      "mention",
      "published",
      "publish_failed",
    ]),
    orgId: z.string(),
    postId: z.string(),
    brandId: z.string(),
    // Null for a system-originated transition; excluded from recipients.
    actorMemberId: z.string().nullable(),
    // mention only: the comment + its validated mentioned members.
    commentId: z.string().optional(),
    mentionedMemberIds: z.array(z.string()).optional(),
    // approve/changes: the reviewer's note, surfaced in the email.
    note: z.string().optional(),
    // published/publish_failed only: the per-platform outcome summary quoted in
    // the email (from the VERIFIED webhook payload, server-derived like all
    // fields here; status kept a lenient string — Zernio owns the vocabulary).
    platforms: z
      .array(
        z.object({
          platform: z.string(),
          status: z.string(),
          publishedUrl: z.string().optional(),
          error: z.string().optional(),
        }),
      )
      .optional(),
  }),
});

/**
 * Post entered CLIENT_REVIEW (E4, §5). Emitted best-effort by the approve action
 * when internal approval routes a post to the client (brand.requiresClientApproval)
 * and by the agency "resend link" action. The job issues/refreshes the post's
 * portal token and emails the brand's client contact the magic link — token
 * minting + email are DB/network side-effects that must run off the request path
 * (§16 / ADR-003), and the raw token is minted INSIDE the job so it never lands
 * in an event payload or Inngest log. Fields are server-derived/trusted.
 */
export const clientReviewEnteredEvent = eventType(
  "portal/client_review.entered",
  {
    schema: z.object({
      orgId: z.string(),
      brandId: z.string(),
      postId: z.string(),
    }),
  },
);

/**
 * Post scheduled (F1, §5 APPROVED → SCHEDULED). Emitted best-effort by the
 * schedule action AFTER it has committed the transition + materialized the
 * post_platforms targets; the job creates the Zernio post (ADR-001/ADR-003 — the
 * network call runs off the request path) and persists `zernio_post_id`, and on
 * permanent failure reverts the post to APPROVED so nothing is stuck SCHEDULED
 * without a Zernio post. Fields are server-derived/trusted (from the ctx).
 */
export const postScheduleRequestedEvent = eventType("post/schedule.requested", {
  schema: z.object({
    orgId: z.string(),
    brandId: z.string(),
    postId: z.string(),
  }),
});

/**
 * Post unscheduled (F1, §5 SCHEDULED → APPROVED). Emitted best-effort by the
 * unschedule action. The job DELETES the Zernio post FIRST, then reverts the
 * post to APPROVED — a failed delete must NOT leave the post APPROVED while it's
 * still live in Zernio and about to publish, so the transition happens only
 * after the delete confirms (onFailure leaves it SCHEDULED; F4 is the backstop).
 * `zernioPostId` is server-read from the post before sending.
 */
export const postUnscheduleRequestedEvent = eventType(
  "post/unschedule.requested",
  {
    schema: z.object({
      orgId: z.string(),
      brandId: z.string(),
      postId: z.string(),
      zernioPostId: z.string(),
    }),
  },
);

/**
 * Post rescheduled (F2 calendar drag, SCHEDULED self-edge). Emitted best-effort
 * by the reschedule action AFTER the DB commit. `scheduledFor`/
 * `previousScheduledFor` are context for logs/failure triage ONLY — the job
 * PUTs the post's CURRENT DB `scheduled_for` at run time, so overlapping drags
 * converge on last-write-wins regardless of event ordering.
 */
export const postRescheduleRequestedEvent = eventType(
  "post/reschedule.requested",
  {
    schema: z.object({
      orgId: z.string(),
      brandId: z.string(),
      postId: z.string(),
      scheduledFor: z.string(),
      previousScheduledFor: z.string().nullable(),
      tz: z.string(),
    }),
  },
);

/**
 * Zernio webhook accepted (F3, ADR-006): sent by /api/webhooks/zernio AFTER
 * the signature-verified delivery is persisted to webhook_events. Sent with a
 * DETERMINISTIC Inngest event id (`zernio-webhook-<providerEventId>`) so a
 * Zernio redelivery re-sends harmlessly (Inngest's 24h dedupe no-ops it) while
 * self-healing a lost first send; beyond 24h the job's own processed_at guard
 * makes a re-run a no-op.
 *
 * The payload carries LOOKUP KEYS ONLY — the job re-reads the stored payload
 * from webhook_events, so nothing signed lands in Inngest logs twice and the
 * job always processes what was actually persisted.
 */
export const zernioWebhookReceivedEvent = eventType("webhook/zernio.received", {
  schema: z.object({
    providerEventId: z.string(),
    // The delivery's `event` string — logs/observability only; the job
    // re-parses the stored payload rather than trusting this routing hint.
    event: z.string(),
    /**
     * Serialization key: the Zernio post id when the delivery concerns a post
     * (so two deliveries for the same post can't interleave their CAS writes),
     * else the provider event id (unique — effectively unlimited concurrency
     * for non-post events). Keying on a payload field keeps the concurrency
     * expression trivial (`event.data.concurrencyKey`).
     */
    concurrencyKey: z.string(),
  }),
});

/**
 * A connected account disconnected in Zernio (F3 → F5). Emitted by the webhook
 * processor after resolving the account; the job emails org owners/admins (per
 * their notification_preferences toggle) — accounts are their §7 matrix
 * responsibility. No social_accounts mutation here: B3's reconcile owns
 * health, F5 owns the reconnect UX. Fields are server-derived (from the
 * verified payload + our resolver), never client input.
 */
export const accountDisconnectedNotificationEvent = eventType(
  "account/disconnected.notification",
  {
    schema: z.object({
      orgId: z.string(),
      brandId: z.string(),
      socialAccountId: z.string(),
      platform: z.string(),
      handle: z.string(),
      displayName: z.string().optional(),
      reason: z.string().optional(),
    }),
  },
);

/**
 * Already-normalized brand voice (B2) shared by the copy + adapt events — a
 * transform-free mirror of VoiceProfile so the Inngest schema (no transforms
 * allowed) accepts it. The action validates the stored jsonb before sending.
 */
const voiceProfileEventSchema = z
  .object({
    tone: z.string().optional(),
    bannedWords: z.array(z.string()).optional(),
    hashtags: z.array(z.string()).optional(),
    samplePosts: z.array(z.string()).optional(),
  })
  .nullable();

/**
 * AI copy generation requested (C2). Emitted by the generateCopy action after
 * it has validated input, authorized, reserved nothing yet, and created the
 * queued generation_jobs row; the worker reserves credits, streams via
 * OpenRouter, and settles/refunds. Fields are already-trusted (server-derived):
 * orgId/credits/modelId come from the ctx + credit_rates, not client input.
 */
export const copyRequestedEvent = eventType("generation/copy.requested", {
  schema: z.object({
    orgId: z.string(),
    jobId: z.string(),
    brandId: z.string(),
    credits: z.number().int(),
    modelId: z.string(),
    // D5: the moderation judge model (credit_rates 'moderation'), resolved in
    // the action so a missing config fails before anything is generated/charged.
    moderationModelId: z.string(),
    platform: postPlatformSchema,
    brief: z.string(),
    // Already-normalized brand voice (B2) — a transform-free mirror of
    // VoiceProfile so the Inngest schema (no transforms allowed) accepts it.
    voiceProfile: voiceProfileEventSchema,
    variantCount: z.number().int(),
    refineFrom: z.string().optional(),
    instruction: z.string().optional(),
  }),
});

/**
 * AI cross-platform adaptation requested (C3). Emitted by the adaptCopy action
 * after it has validated input, authorized, and created the queued
 * generation_jobs row; the worker reserves N credits (one per platform),
 * adapts per platform via OpenRouter, and settles / refunds failed platforms.
 * Fields are already-trusted (server-derived): orgId/creditsPerPlatform/modelId
 * come from the ctx + credit_rates, not client input.
 */
export const copyAdaptRequestedEvent = eventType(
  "generation/copy.adapt.requested",
  {
    schema: z.object({
      orgId: z.string(),
      jobId: z.string(),
      brandId: z.string(),
      // Cost of adapting ONE platform; total reserved = this × platforms.length.
      creditsPerPlatform: z.number().int(),
      modelId: z.string(),
      // D5 moderation judge model (see copyRequestedEvent).
      moderationModelId: z.string(),
      platforms: z.array(postPlatformSchema),
      sourceCaption: z.string(),
      voiceProfile: voiceProfileEventSchema,
    }),
  },
);

/**
 * AI image generation requested (D2). Emitted by the generateImage action after
 * it has validated input, authorized, and created the queued generation_jobs
 * row; the worker reserves N credits (one per variant), generates each variant
 * via OpenRouter's Image API, stores it in R2, and settles / refunds failed
 * variants. Fields are already-trusted (server-derived): orgId/creditsPerImage/
 * modelId come from the ctx + credit_rates, not client input. The prompt is the
 * assembled final prompt (domain/image-prompt). `platform` is optional context
 * for provenance only — the asset is brand-scoped, not platform-bound.
 */
export const imageRequestedEvent = eventType("generation/image.requested", {
  schema: z.object({
    orgId: z.string(),
    jobId: z.string(),
    brandId: z.string(),
    // Cost of ONE image; total reserved = this × variantCount.
    creditsPerImage: z.number().int(),
    modelId: z.string(),
    // D5: the moderation judge model (credit_rates 'moderation'), resolved in
    // the action so a missing config fails before anything is generated/charged.
    moderationModelId: z.string(),
    // The user's raw image description; the job assembles the final prompt from
    // it + brand style (domain/image-prompt), mirroring copy/adapt.
    prompt: z.string(),
    // One of the D1 presets (transform-free enum, Inngest-safe) so the type
    // flows to generateImages without a cast; the action validates the same set.
    aspectRatio: z.enum(IMAGE_ASPECT_PRESET_IDS),
    variantCount: z.number().int(),
    // Brand voice (B2) — only `tone` shapes the image; a transform-free mirror.
    voiceProfile: voiceProfileEventSchema,
    // Optional provenance context — the asset is brand-scoped, not platform-bound.
    platform: postPlatformSchema.optional(),
  }),
});
