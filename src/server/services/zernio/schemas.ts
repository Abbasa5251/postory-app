import "server-only";
import * as z from "zod";

/**
 * Zod schemas for Zernio API responses (AGENTS.md §9: external responses are
 * parsed at the boundary, never trusted). This module is the ONLY place that
 * knows Zernio's wire shapes.
 *
 * Field names below are CONFIRMED against the Zernio OpenAPI spec v1.0.4
 * (docs.zernio.com/api/openapi, `SocialAccount` schema): the accounts list is
 * `{ accounts: SocialAccount[], hasAnalyticsAccess }`, a `SocialAccount` has
 * `_id`, `platform`, `username`, `displayName`, `profilePicture` (avatar URL,
 * may be null), `profileUrl`, `isActive`, `needsReconnection`. connect returns
 * `authUrl`; profile create returns `{ profile: { _id, … } }`. `.passthrough()`
 * + optional fields mean an unexpected-but-present field never throws; a
 * genuinely missing required field (`_id`, `platform`) still fails loudly.
 *
 * `/accounts/health` is likewise CONFIRMED against the same spec
 * (`getAllAccountsHealth`): `{ summary, accounts: [{ accountId, status,
 * canPost, needsReconnect, … }] }` — each entry keyed by `accountId` (NOT the
 * list's `_id`), with `needsReconnect` as the definitive re-auth signal.
 */

/** GET /v1/connect/{platform} → { authUrl } */
export const connectResponseSchema = z.object({
  authUrl: z.string().url(),
});

/** POST /v1/profiles → { profile: { _id, … } } */
export const profileCreateResponseSchema = z.object({
  profile: z.object({ _id: z.string().min(1) }).passthrough(),
});

/**
 * One account from GET /v1/accounts (the `SocialAccount` schema). `_id` +
 * `platform` are required; `username`/`displayName` carry the handle and
 * `profilePicture` the avatar URL (nullable per the spec — a platform that
 * exposes no picture sends null).
 */
export const zernioAccountSchema = z
  .object({
    _id: z.string().min(1),
    platform: z.string().min(1),
    username: z.string().optional(),
    displayName: z.string().optional(),
    profilePicture: z.string().nullable().optional(),
  })
  .passthrough();

/** GET /v1/accounts → { accounts: [...] } */
export const accountsResponseSchema = z.object({
  accounts: z.array(zernioAccountSchema),
});

export type ZernioAccountRaw = z.infer<typeof zernioAccountSchema>;

/** Our normalized account — what the DAL persists (status is set separately, from health). */
export type NormalizedAccount = {
  zernioAccountId: string;
  platform: string;
  handle: string;
  avatarUrl: string | null;
};

/** Map a raw Zernio account onto our columns (`SocialAccount` → our shape). */
export function normalizeAccount(raw: ZernioAccountRaw): NormalizedAccount {
  const handle = raw.username ?? raw.displayName ?? raw._id;
  const avatarUrl = raw.profilePicture ?? null;
  return {
    zernioAccountId: raw._id,
    platform: raw.platform,
    handle,
    avatarUrl,
  };
}

/**
 * Account-health entry from `GET /v1/accounts/health` (spec v1.0.4). Keyed by
 * `accountId` — the SAME account identity the accounts list exposes as `_id`,
 * just named differently in the health payload. `status` kept a lenient string
 * (spec enum healthy/warning/error) so an added value can't fail the parse and
 * silently disable the whole health refresh.
 */
export const accountHealthEntrySchema = z
  .object({
    accountId: z.string().min(1),
    status: z.string().optional(),
    canPost: z.boolean().optional(),
    needsReconnect: z.boolean().optional(),
  })
  .passthrough();

export const accountsHealthResponseSchema = z.object({
  accounts: z.array(accountHealthEntrySchema),
});

export type AccountHealthEntry = z.infer<typeof accountHealthEntrySchema>;

/** Our two-value connection status (B3 / ADR-009 re-amended). */
export type AccountStatus = "connected" | "needs_reauth";

/**
 * Pure health → status mapping (the #30 seam). A health entry that clearly
 * cannot post → `needs_reauth` (fires the Reconnect prompt); anything else,
 * including an absent/unknown signal, is optimistically `connected` (a false
 * "connected" surfaces later as a publish failure, whereas a false
 * "needs_reauth" would nag the user to reconnect a working account).
 */
/**
 * POST /v1/posts response (F1), CONFIRMED against the OpenAPI spec: a success
 * returns `{ message, post: Post }`; an `x-request-id` retry within the ~5-min
 * idempotency window returns HTTP 200 with the original under `existingPost`
 * instead — so we accept EITHER key. `Post._id` is the id we persist as
 * `posts.zernio_post_id`; `platforms[]` carries the per-platform breakdown
 * (kept lenient — F3 webhooks are the authoritative per-platform status source).
 */
const zernioPostSchema = z
  .object({
    _id: z.string().min(1),
    status: z.string().optional(),
    platforms: z
      .array(z.object({ platform: z.string().optional() }).passthrough())
      .optional(),
  })
  .passthrough();

export const postCreateResponseSchema = z
  .object({
    post: zernioPostSchema.optional(),
    existingPost: zernioPostSchema.optional(),
  })
  .passthrough();

export type ZernioPostRaw = z.infer<typeof zernioPostSchema>;

/**
 * PUT /v1/posts/{postId} response (F2 reschedule), per the OpenAPI spec
 * (v1.0.4 `PostUpdateResponse`): `{ message, post }`. Kept lenient like the
 * create response — the DB is the source of truth (ADR-001); we only surface
 * `post.status` for logging.
 */
export const postUpdateResponseSchema = z
  .object({
    message: z.string().optional(),
    post: zernioPostSchema.optional(),
  })
  .passthrough();

/** The created (or idempotently-returned) Zernio post, whichever key carried it. */
export function normalizePostCreate(
  raw: z.infer<typeof postCreateResponseSchema>,
): { zernioPostId: string } {
  const post = raw.post ?? raw.existingPost;
  if (!post) {
    // Neither key present → the response shape we rely on is gone; fail loudly
    // (the client maps this to a BAD_RESPONSE ZernioError).
    throw new Error("Zernio create-post response had no post.");
  }
  return { zernioPostId: post._id };
}

/**
 * Webhook payloads (F3), CONFIRMED against the OpenAPI spec v1.0.4 `webhooks`
 * object: every delivery carries a required top-level `id` ("Stable webhook
 * event ID" — our webhook_events dedupe key), `event`, and `timestamp`. Post
 * events carry `post.id` (the id we persisted as `posts.zernio_post_id`) and a
 * per-platform breakdown whose entries include `accountId` (the SocialAccount
 * id we store as `social_accounts.zernio_account_id`), `platformPostId`,
 * `publishedUrl`, and `error`. `post.failed` fires only when ALL platforms
 * failed; mixed outcomes arrive as `post.partial` (deferred to F5).
 *
 * The envelope is deliberately minimal — the route accepts ANY valid-signature
 * event (known or not) so an unrecognized event type is stored + acked, never
 * 400'd into a Zernio retry storm. `id` is optional HERE only so a signed but
 * undocumented shape still ingests (deriveProviderEventId falls back to a body
 * hash); the typed per-event schemas require it.
 */
export const zernioWebhookEnvelopeSchema = z
  .object({
    id: z.string().min(1).optional(),
    event: z.string().min(1),
    timestamp: z.string().optional(),
  })
  .passthrough();

export type ZernioWebhookEnvelope = z.infer<typeof zernioWebhookEnvelopeSchema>;

/** One per-platform outcome entry from a post webhook's `platforms[]`. */
export const zernioWebhookPlatformSchema = z
  .object({
    platform: z.string().min(1),
    status: z.string().min(1),
    accountId: z.string().optional(),
    platformPostId: z.string().optional(),
    publishedUrl: z.string().optional(),
    error: z.string().optional(),
  })
  .passthrough();

/** post.published / post.failed / post.partial delivery body. */
export const zernioPostWebhookSchema = z
  .object({
    id: z.string().min(1),
    event: z.enum(["post.published", "post.failed", "post.partial"]),
    timestamp: z.string(),
    post: z
      .object({
        id: z.string().min(1),
        status: z.string().optional(),
        scheduledFor: z.string().optional(),
        publishedAt: z.string().nullable().optional(),
        platforms: z.array(zernioWebhookPlatformSchema).default([]),
      })
      .passthrough(),
  })
  .passthrough();

export type ZernioPostWebhook = z.infer<typeof zernioPostWebhookSchema>;

/** account.disconnected delivery body. */
export const zernioAccountDisconnectedWebhookSchema = z
  .object({
    id: z.string().min(1),
    event: z.literal("account.disconnected"),
    timestamp: z.string(),
    account: z
      .object({
        accountId: z.string().min(1),
        profileId: z.string().optional(),
        platform: z.string().min(1),
        username: z.string().optional(),
        displayName: z.string().optional(),
        // Spec enum intentional|unintentional — kept lenient so an added value
        // can't fail the parse and drop a disconnect alert.
        disconnectionType: z.string().optional(),
        reason: z.string().optional(),
      })
      .passthrough(),
  })
  .passthrough();

export type ZernioAccountDisconnectedWebhook = z.infer<
  typeof zernioAccountDisconnectedWebhookSchema
>;

/**
 * Best-effort Zernio post id from an arbitrary (signed) webhook payload — the
 * route uses it as the processing job's serialization key so two deliveries
 * for the same post can't interleave. Null for non-post events.
 */
const zernioWebhookPostRefSchema = z
  .object({ post: z.object({ id: z.string().min(1) }).passthrough() })
  .passthrough();

export function zernioWebhookPostId(payload: unknown): string | null {
  const parsed = zernioWebhookPostRefSchema.safeParse(payload);
  return parsed.success ? parsed.data.post.id : null;
}

export function healthToStatus(entry: AccountHealthEntry): AccountStatus {
  // `needsReconnect` is Zernio's definitive re-auth signal — trust it first.
  if (entry.needsReconnect === true) return "needs_reauth";
  // Otherwise stay conservative: `connected` requires a POSITIVE signal;
  // anything unknown/absent/negative is `needs_reauth`. A false "reconnect" nag
  // is recoverable in one click, whereas a false "connected" becomes a silent
  // publish failure.
  if (entry.canPost === true) return "connected";
  if (
    entry.status &&
    ["healthy", "active", "connected", "ok"].includes(
      entry.status.toLowerCase(),
    )
  ) {
    return "connected";
  }
  return "needs_reauth";
}
