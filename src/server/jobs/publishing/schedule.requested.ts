import "server-only";
import { PLATFORM_CONFIG, type Platform } from "@/lib/platforms/config";
import { firstCaption } from "@/lib/validation/posts";
import { getSystemCtx } from "@/server/auth/context";
import { getMediaByIds } from "@/server/dal/media";
import {
  getPostForSchedule,
  listPostPlatformTargets,
  persistZernioPostId,
  revertSchedule,
} from "@/server/dal/posts";
import {
  createPost,
  type ZernioMediaItem,
  type ZernioPlatformEntry,
} from "@/server/services/zernio";
import { publicUrl } from "@/server/services/storage";
import { log } from "@/server/services/observability";
import { inngest } from "../client";
import { postScheduleRequestedEvent } from "../events";

const JOB_NAME = "post/schedule.requested";

/**
 * The per-platform `platformSpecificData` a platform REQUIRES for Zernio to
 * accept/publish it (verified against the Zernio OpenAPI): YouTube needs a title
 * (max 100 chars — derive from the caption's first line); TikTok needs the
 * consent flags. Pure so the job test can assert it. Config-worthy if this grows
 * (§4) — kept minimal for F1.
 */
function platformSpecificData(
  platform: Platform,
  caption: string,
): Record<string, unknown> | undefined {
  if (platform === "youtube") {
    const firstLine = caption.split("\n")[0]?.trim() ?? "";
    const title = (firstLine || "Untitled").slice(0, 100);
    return { title };
  }
  if (platform === "tiktok") {
    return {
      contentPreviewConfirmed: true,
      expressConsentGiven: true,
      allowComment: true,
      allowDuet: true,
      allowStitch: true,
    };
  }
  return undefined;
}

/** media_assets.kind → Zernio media type (F1 handles image/video only). */
function mediaType(kind: string): ZernioMediaItem["type"] {
  return kind === "video" ? "video" : "image";
}

/**
 * Create the scheduled Zernio post (F1, ADR-001/ADR-003). The schedule action
 * has already committed APPROVED → SCHEDULED and materialized the post_platforms
 * targets; this job (off the request path) builds the Zernio payload — one entry
 * per target account, each carrying that platform's own caption (`customContent`)
 * + media (`customMedia`) — creates the post, and persists `zernio_post_id`.
 *
 * `requestId` = our post id rides Zernio's `x-request-id` idempotency header, so
 * an Inngest step retry within Zernio's ~5-min window returns the original post
 * instead of duplicating it (paired with `persistZernioPostId`'s SCHEDULED CAS).
 *
 * onFailure reverts the post to APPROVED (clearing the schedule + post_platforms)
 * so a permanent Zernio failure never leaves a post stuck SCHEDULED with no
 * Zernio post behind it (the §invariant "no scheduled post is silently dropped"
 * — F4's reconciliation sweep is the longer-term backstop).
 *
 * §13 hotspot: a Zernio publishing-path write + a state-machine-adjacent revert.
 */
export const schedulePostJob = inngest.createFunction(
  {
    id: "publishing-schedule",
    retries: 2,
    concurrency: { key: "event.data.orgId", limit: 5 },
    triggers: [postScheduleRequestedEvent],
    onFailure: async ({ event, step }) => {
      const d = event.data.event.data;
      const ctx = getSystemCtx(d.orgId, JOB_NAME);
      await step.run("revert-on-failure", async () => {
        try {
          await revertSchedule(ctx, {
            postId: d.postId,
            auditAction: "post.schedule_reverted",
          });
        } catch (error) {
          // Already reverted / no longer SCHEDULED (raced unschedule/edit) —
          // the revert CAS matched 0 rows and threw NotFound. Nothing to undo.
          log.warn("schedule failure: nothing to revert", {
            event: "post.schedule.revert_noop",
            orgId: d.orgId,
            postId: d.postId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });
    },
  },
  async ({ event, step }) => {
    const d = event.data;
    const ctx = getSystemCtx(d.orgId, JOB_NAME);

    const prepared = await step.run("prepare", async () => {
      const [post, targets] = await Promise.all([
        getPostForSchedule(ctx, d.postId),
        listPostPlatformTargets(ctx, d.postId),
      ]);
      // Raced out of SCHEDULED (unschedule/edit) between enqueue and run — don't
      // create a Zernio post for a post that no longer wants one.
      if (post.status !== "SCHEDULED") {
        return { skip: true as const, reason: "not_scheduled" };
      }
      if (!post.scheduledFor || !post.scheduledTz || targets.length === 0) {
        return { skip: true as const, reason: "no_schedule_or_targets" };
      }

      // Resolve every referenced media id once → public URL by id.
      const mediaIds = post.content
        ? [
            ...new Set(
              Object.values(post.content.variants).flatMap(
                (v) => v?.mediaIds ?? [],
              ),
            ),
          ]
        : [];
      const media = await getMediaByIds(ctx, mediaIds);
      const urlById = new Map(
        media.map((m) => [
          m.id,
          { url: publicUrl(m.r2Key), type: mediaType(m.kind) },
        ]),
      );

      const platforms: ZernioPlatformEntry[] = targets.map((t) => {
        const variant = post.content?.variants[t.platform];
        const caption = variant?.caption ?? "";
        const customMedia = (variant?.mediaIds ?? [])
          .map((id) => urlById.get(id))
          .filter((m): m is { url: string; type: ZernioMediaItem["type"] } =>
            Boolean(m),
          )
          .map((m) => ({ type: m.type, url: m.url }));
        return {
          platform: PLATFORM_CONFIG[t.platform].zernioSlug,
          accountId: t.zernioAccountId,
          customContent: caption,
          customMedia: customMedia.length > 0 ? customMedia : undefined,
          platformSpecificData: platformSpecificData(t.platform, caption),
        };
      });

      return {
        skip: false as const,
        content: firstCaption(post.content),
        platforms,
        scheduledFor: post.scheduledFor.toISOString(),
        timezone: post.scheduledTz,
      };
    });

    if (prepared.skip) {
      log.warn("schedule job skipped", {
        event: "post.schedule.skipped",
        orgId: d.orgId,
        postId: d.postId,
        reason: prepared.reason,
      });
      return { scheduled: false, reason: prepared.reason };
    }

    const { zernioPostId } = await step.run("create-zernio-post", () =>
      createPost(
        {
          content: prepared.content,
          platforms: prepared.platforms,
          scheduledFor: prepared.scheduledFor,
          timezone: prepared.timezone,
        },
        // x-request-id: our post id → idempotent create across step retries.
        d.postId,
      ),
    );

    const persisted = await step.run("persist-zernio-id", () =>
      persistZernioPostId(ctx, { postId: d.postId, zernioPostId }),
    );

    log.info("post scheduled to Zernio", {
      event: "post.schedule.created",
      orgId: d.orgId,
      postId: d.postId,
      zernioPostId,
      applied: persisted.applied,
    });
    return { scheduled: true, zernioPostId, applied: persisted.applied };
  },
);
