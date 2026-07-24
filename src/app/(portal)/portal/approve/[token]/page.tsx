import { Clock } from "lucide-react";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import type { PreviewIdentity } from "@/components/features/composer/post-preview";
import { PortalApprovalView } from "@/components/features/portal/portal-approval-view";
import { EmptyState } from "@/components/ui/empty-state";
import { PLATFORMS, type Platform } from "@/lib/platforms/config";
import { getPortalCtx } from "@/server/auth/portal-context";
import {
  getPortalMediaByIds,
  getPortalPost,
  listPortalSocialAccounts,
} from "@/server/dal/portal";
import { toMediaAssetView } from "@/server/media-views";
import { checkFixedWindow, clientIp } from "@/server/services/redis/rate-limit";

/** Portal page loads per IP per window (§7 — bounds token-enumeration volume). */
const LOAD_LIMIT = 60;
const LOAD_WINDOW_SECONDS = 60;

/**
 * Client-portal approval page (E4). Thin (§5): rate-limit the load, resolve the
 * token → PortalCtx (no session), fetch the single scoped CLIENT_REVIEW post,
 * build the same feed-accurate preview the agency sees, and hand it to the
 * client view. A bad/expired/revoked/already-decided token → notFound() (the
 * portal-flavored 404, no existence leak). `params` is a Promise in Next 16.
 */
export default async function PortalApprovePage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;

  // Throttle enumeration before touching the token (§7). Fail-open.
  const allowed = await checkFixedWindow(
    `portal:load:${clientIp(await headers())}`,
    LOAD_LIMIT,
    LOAD_WINDOW_SECONDS,
  );
  if (!allowed) {
    return (
      <div className="mx-auto max-w-md">
        <EmptyState
          className="border-solid"
          icon={<Clock className="size-5" />}
          title="Too many requests"
          description="Please wait a moment and refresh the page."
        />
      </div>
    );
  }

  const ctx = await getPortalCtx(token);
  if (!ctx || ctx.capability !== "approve") notFound();

  // One token = one post (E4). No scoped post → nothing to review.
  const postId = ctx.postIds[0];
  if (!postId) notFound();

  const post = await getPortalPost(ctx, postId);
  // Null when the post left CLIENT_REVIEW (already decided) or isn't scoped.
  if (!post) notFound();

  // Per-platform preview identity: the brand's first connected account for each
  // platform, falling back to the brand logo/name (mirrors the approvals page).
  const accounts = await listPortalSocialAccounts(ctx);
  const firstByPlatform = new Map<Platform, (typeof accounts)[number]>();
  for (const account of accounts) {
    if (!firstByPlatform.has(account.platform))
      firstByPlatform.set(account.platform, account);
  }
  const identities = {} as Record<Platform, PreviewIdentity>;
  for (const platform of PLATFORMS) {
    const account = firstByPlatform.get(platform);
    identities[platform] = {
      handle: account?.handle ?? null,
      avatarUrl: account?.avatarUrl ?? post.brandLogoUrl ?? null,
      name: post.brandName,
    };
  }

  // Resolve the post's attached media (token-scoped read) to serving views.
  const mediaIds = new Set<string>();
  for (const variant of Object.values(post.content?.variants ?? {})) {
    for (const id of variant?.mediaIds ?? []) mediaIds.add(id);
  }
  const mediaAssets = (await getPortalMediaByIds(ctx, [...mediaIds])).map(
    toMediaAssetView,
  );

  return (
    <PortalApprovalView
      token={token}
      postId={post.id}
      orgName={post.orgName}
      brandName={post.brandName}
      brandLogoUrl={post.brandLogoUrl}
      content={post.content}
      mediaAssets={mediaAssets}
      identities={identities}
    />
  );
}
