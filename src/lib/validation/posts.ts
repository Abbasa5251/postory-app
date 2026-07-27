import * as z from "zod";
import {
  PLATFORMS,
  PLATFORM_CONFIG,
  type Platform,
} from "@/lib/platforms/config";

/**
 * Post / composer input schemas (C1). Canonical zod home per AGENTS.md §4 —
 * compose, never redeclare. Validated at the server-action boundary (§7/§9)
 * and reused by the client composer for parity between the live char counter
 * and what actually persists.
 *
 * `postContentSchema` defines the shape stored in `post_versions.content`
 * (the "opaque, shaped by Epic C" JSONB column): the selected target platforms
 * plus one caption variant per target. Per-platform caption ceilings come from
 * the single source of truth (`PLATFORM_CONFIG[p].charLimit`, PRD §6), never
 * hardcoded here.
 */

/** A launch platform id — built from the config tuple so the list stays single-sourced. */
export const postPlatformSchema = z.enum(PLATFORMS);

/** One platform's caption variant. Empty is allowed — a draft may be incomplete. */
const captionVariantSchema = z.object({
  caption: z.string(),
  // Attached media asset ids for this platform (C4). Logical refs to
  // media_assets.id — the DAL writes their de-duped union to
  // post_versions.media_ids. Per-platform specs are advisory in the composer
  // and hard-gated at publish (D-C4-3); here we validate structure only.
  mediaIds: z.array(z.uuid()).optional(),
});

export const postContentSchema = z
  .object({
    targets: z
      .array(postPlatformSchema)
      // Dedupe: the composer toggles chips, a hostile client could repeat one.
      .transform((ts) => [...new Set(ts)])
      .pipe(
        z
          .array(postPlatformSchema)
          .min(1, "Select at least one platform to publish to."),
      ),
    // partialRecord (not record): only targeted platforms carry a variant;
    // a full Record would force all six keys to be present.
    variants: z.partialRecord(postPlatformSchema, captionVariantSchema),
  })
  .superRefine((content, ctx) => {
    for (const platform of content.targets) {
      const variant = content.variants[platform];
      if (!variant) {
        ctx.addIssue({
          code: "custom",
          message: `Missing caption for ${PLATFORM_CONFIG[platform].label}.`,
          path: ["variants", platform],
        });
        continue;
      }
      const limit = PLATFORM_CONFIG[platform].charLimit;
      if (variant.caption.length > limit) {
        ctx.addIssue({
          code: "custom",
          message: `${PLATFORM_CONFIG[platform].label} caption must be at most ${limit.toLocaleString()} characters.`,
          path: ["variants", platform, "caption"],
        });
      }
      // Per-platform media count ceiling (C4) — reuse the config cap, never
      // hardcode. The composer guards this for UX; this is the real enforcement.
      const maxAttachments = PLATFORM_CONFIG[platform].media.maxAttachments;
      if ((variant.mediaIds?.length ?? 0) > maxAttachments) {
        ctx.addIssue({
          code: "custom",
          message: `${PLATFORM_CONFIG[platform].label} allows at most ${maxAttachments} media item${maxAttachments === 1 ? "" : "s"}.`,
          path: ["variants", platform, "mediaIds"],
        });
      }
    }
  });

/** The canonical `post_versions.content` shape (C1-owned). */
export type PostContent = z.infer<typeof postContentSchema>;

/**
 * Save-draft input (C1). `postId` present → edit an existing DRAFT; absent →
 * create a new one. `brandId`/`postId` are re-checked server-side against the
 * caller's org + brand access in the DAL (§7); the client is hostile.
 */
export const saveDraftSchema = z.object({
  brandId: z.uuid("Brand id is required."),
  postId: z.uuid().optional(),
  content: postContentSchema,
});

export type SaveDraftInput = z.infer<typeof saveDraftSchema>;

/**
 * Post lifecycle transition inputs (E1, §5). Each carries only the post id
 * (re-scoped server-side against the caller's org + brand access in the DAL —
 * the client is hostile, §7); the current status + legal edge are derived
 * server-side from the persisted post, never trusted from the client.
 */
export const submitPostSchema = z.object({
  postId: z.uuid("Post id is required."),
});
export type SubmitPostInput = z.infer<typeof submitPostSchema>;

/** Internal approval; an optional note travels onto the approvals record. */
export const approvePostSchema = z.object({
  postId: z.uuid("Post id is required."),
  note: z.string().trim().max(2000).optional(),
});
export type ApprovePostInput = z.infer<typeof approvePostSchema>;

/** Internal request-changes; the note is required — it's the feedback. */
export const requestChangesSchema = z.object({
  postId: z.uuid("Post id is required."),
  note: z
    .string()
    .trim()
    .min(1, "Add a note so the creator knows what to change.")
    .max(2000),
});
export type RequestChangesInput = z.infer<typeof requestChangesSchema>;

/**
 * Schedule an APPROVED post (F1). The client sends a wall-clock `date`
 * (YYYY-MM-DD) + `time` (HH:MM) that the user reads in the brand's timezone; the
 * action converts it to a UTC instant against the brand's stored tz
 * (`wallTimeToUtc`, §9) — never trusting a client-supplied timezone. The target
 * accounts are resolved server-side from the post's content targets, not sent.
 */
export const schedulePostSchema = z.object({
  postId: z.uuid("Post id is required."),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a valid date."),
  time: z.string().regex(/^\d{2}:\d{2}$/, "Pick a valid time."),
});
export type SchedulePostInput = z.infer<typeof schedulePostSchema>;

/** Unschedule a SCHEDULED post (F1): back to APPROVED + delete the Zernio post. */
export const unschedulePostSchema = z.object({
  postId: z.uuid("Post id is required."),
});
export type UnschedulePostInput = z.infer<typeof unschedulePostSchema>;

/**
 * Reschedule a SCHEDULED post (F2 calendar drag): the same wall-clock
 * `{postId, date, time}` contract as `schedulePostSchema` (§4 — one schema per
 * shape), converted against the brand's stored tz by the action. Only the
 * instant moves; targets/accounts are untouched.
 */
export const reschedulePostSchema = schedulePostSchema;
export type ReschedulePostInput = z.infer<typeof reschedulePostSchema>;

/**
 * Per-platform publish outcome stored in `posts.publish_result` (F3) — written
 * by the Zernio webhook processor, parsed back by any UI that surfaces publish
 * results (F5 failure UX, G2 metrics). Single source per §4: the processor
 * builds this shape and readers narrow the jsonb through it. `receivedAt` is
 * the webhook's own timestamp; entries mirror the delivery's `platforms[]`
 * (status kept a lenient string — Zernio owns the vocabulary).
 */
export const publishResultSchema = z.object({
  event: z.enum(["post.published", "post.failed"]),
  receivedAt: z.string(),
  platforms: z.array(
    z.object({
      platform: z.string(),
      status: z.string(),
      publishedUrl: z.string().optional(),
      platformPostId: z.string().optional(),
      error: z.string().optional(),
    }),
  ),
});
export type PublishResult = z.infer<typeof publishResultSchema>;

/**
 * UTM tracked-link builder input (C6). Client-only — the composer's link
 * helper parses the form through this, then `buildUtmUrl` composes the URL
 * that gets inserted into the caption as plain text (no persistence of its
 * own; it rides the caption in `postContentSchema`). Home here per §4.
 */
export const utmFormSchema = z.object({
  baseUrl: z.httpUrl("Enter a valid URL (including https://)."),
  source: z.string().trim().min(1, "Source is required."),
  medium: z.string().trim().min(1, "Medium is required."),
  campaign: z.string().trim().min(1, "Campaign is required."),
  term: z.string().trim().optional(),
  content: z.string().trim().optional(),
});

export type UtmFormInput = z.infer<typeof utmFormSchema>;

/** Convenience: the empty content a fresh composer starts from. */
export function emptyPostContent(): PostContent {
  return { targets: [], variants: {} };
}

/** Narrow unknown JSONB (a stored `post_versions.content`) to `PostContent`. */
export function parsePostContent(value: unknown): PostContent {
  return postContentSchema.parse(value);
}

/**
 * The first target platform's caption (or "" when there's no content/target/
 * caption) — the excerpt the notification emails quote. Shared by the E3 + E4
 * notification jobs (§4 — single source, don't re-inline).
 */
export function firstCaption(content: PostContent | null): string {
  if (!content) return "";
  const platform = content.targets[0];
  return platform ? (content.variants[platform]?.caption ?? "") : "";
}

// Re-export for consumers that only need the platform type alongside content.
export type { Platform };
