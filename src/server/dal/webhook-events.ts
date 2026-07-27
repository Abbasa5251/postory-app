import "server-only";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db/db";
import { socialAccounts } from "@/db/schemas/brands";
import { posts } from "@/db/schemas/posts";
import { webhookEvents } from "@/db/schemas/webhooks";
import type { PostStatus } from "@/server/domain/post-state";

/**
 * webhook_events DAL (F3, ADR-006) — the DELIBERATE exception to the
 * ctx-first, org-scoped DAL contract (AGENTS.md §6), same class as
 * `listOrgIdsForSweep`: a webhook arrives BEFORE org resolution (the payload
 * carries Zernio ids, not tenant ids), so ingest and resolution cannot take an
 * AuthCtx. The exception is tightly bounded:
 *
 *   - Writers/resolvers here are reachable ONLY from the webhook route (whose
 *     gate is the HMAC signature) and the processing job — never from a
 *     request/action path with a user behind it.
 *   - Resolvers return the minimal resolution tuple (org/post/account ids +
 *     routing fields), NEVER content. All tenant DATA still flows through the
 *     org-scoped DAL under the `getSystemCtx(orgId, …)` the job builds from
 *     the resolved org.
 *   - `webhook_events.org_id` is nullable by design; the processor back-fills
 *     it once resolved (the schema header documents this lifecycle).
 *
 * §13 hotspot: new DAL scoping behavior — flagged for human review.
 */

export type WebhookProvider = "zernio";

/**
 * Ingest one delivery (route-side). Replay-safe: `onConflictDoNothing` on the
 * (provider, provider_event_id) unique means a redelivery reports
 * `duplicate: true` instead of erroring, and the route still 200s + re-sends
 * the (Inngest-deduped) processing event. No audit row: ingest is not a tenant
 * mutation — the processor's org-scoped writes audit themselves.
 */
export async function insertWebhookEvent(input: {
  provider: WebhookProvider;
  providerEventId: string;
  payload: unknown;
}): Promise<{ id: string; duplicate: boolean }> {
  const [inserted] = await db
    .insert(webhookEvents)
    .values({
      provider: input.provider,
      providerEventId: input.providerEventId,
      payload: input.payload,
    })
    .onConflictDoNothing({
      target: [webhookEvents.provider, webhookEvents.providerEventId],
    })
    .returning({ id: webhookEvents.id });
  if (inserted) return { id: inserted.id, duplicate: false };
  const existing = await getWebhookEventByProviderId(
    input.provider,
    input.providerEventId,
  );
  if (!existing) {
    // Conflict said the row exists but the read missed it — only plausible on
    // a torn read; surface loudly rather than pretend ingestion succeeded.
    throw new Error(
      `webhook_events conflict without a readable row (${input.provider}:${input.providerEventId})`,
    );
  }
  return { id: existing.id, duplicate: true };
}

export type WebhookEventRow = {
  id: string;
  provider: string;
  providerEventId: string;
  payload: unknown;
  processedAt: Date | null;
  error: string | null;
};

/** Job-side load by the provider's stable event id (the event payload key). */
export async function getWebhookEventByProviderId(
  provider: WebhookProvider,
  providerEventId: string,
): Promise<WebhookEventRow | null> {
  const [row] = await db
    .select({
      id: webhookEvents.id,
      provider: webhookEvents.provider,
      providerEventId: webhookEvents.providerEventId,
      payload: webhookEvents.payload,
      processedAt: webhookEvents.processedAt,
      error: webhookEvents.error,
    })
    .from(webhookEvents)
    .where(
      and(
        eq(webhookEvents.provider, provider),
        eq(webhookEvents.providerEventId, providerEventId),
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * Stamp a delivery processed (job success/no-op paths): sets `processed_at`,
 * back-fills `org_id` when resolution succeeded, and records an optional note
 * in `error` for the ignored/deferred outcomes (e.g. "ignored:webhook.test",
 * "partial_deferred_f5") so the row explains itself. `processed_at IS NOT
 * NULL` is what removes it from the unprocessed-tail index (F4's sweep scan).
 */
export async function markWebhookEventProcessed(
  id: string,
  opts: { orgId?: string | null; note?: string } = {},
): Promise<void> {
  await db
    .update(webhookEvents)
    .set({
      processedAt: new Date(),
      ...(opts.orgId ? { orgId: opts.orgId } : {}),
      ...(opts.note ? { error: opts.note } : {}),
    })
    .where(eq(webhookEvents.id, id));
}

/**
 * Stamp a permanent processing failure (the job's onFailure): records the
 * error and leaves `processed_at` NULL so the F4 sweep still finds the row in
 * the unprocessed tail. Guarded on `processed_at IS NULL` so a late-firing
 * onFailure can never scribble over a delivery that another attempt processed.
 */
export async function markWebhookEventError(
  id: string,
  error: string,
): Promise<void> {
  await db
    .update(webhookEvents)
    .set({ error })
    .where(and(eq(webhookEvents.id, id), isNull(webhookEvents.processedAt)));
}

/**
 * UNSCOPED resolver (job-only): a Zernio post id → the owning org + our post
 * identity, via the `posts_zernio_post_uidx` unique. Returns the resolution
 * tuple only (ids + status for CAS context) — the job builds a
 * `getSystemCtx(orgId, …)` from it and reads/writes everything else through
 * the org-scoped posts DAL. Null when nothing matches (drift — F4 territory).
 */
export async function resolvePostByZernioPostId(
  zernioPostId: string,
): Promise<{
  orgId: string;
  postId: string;
  brandId: string;
  status: PostStatus;
} | null> {
  const [row] = await db
    .select({
      orgId: posts.orgId,
      postId: posts.id,
      brandId: posts.brandId,
      status: posts.status,
    })
    .from(posts)
    .where(eq(posts.zernioPostId, zernioPostId))
    .limit(1);
  if (!row) return null;
  // Cast: the posts_status_check CHECK guarantees status is a PostStatus token.
  return { ...row, status: row.status as PostStatus };
}

/**
 * UNSCOPED resolver (job-only): a Zernio account id → the owning org + our
 * account identity, via the `social_accounts_zernio_account_uidx` unique.
 * Same contract as `resolvePostByZernioPostId`: resolution tuple only.
 */
export async function resolveAccountByZernioAccountId(
  zernioAccountId: string,
): Promise<{
  orgId: string;
  brandId: string;
  socialAccountId: string;
  platform: string;
  handle: string;
} | null> {
  const [row] = await db
    .select({
      orgId: socialAccounts.orgId,
      brandId: socialAccounts.brandId,
      socialAccountId: socialAccounts.id,
      platform: socialAccounts.platform,
      handle: socialAccounts.handle,
    })
    .from(socialAccounts)
    .where(eq(socialAccounts.zernioAccountId, zernioAccountId))
    .limit(1);
  return row ?? null;
}
