import { FileText } from "lucide-react";
import Link from "next/link";
import type { PreviewIdentity } from "@/components/features/composer/post-preview";
import { PostsFilters } from "@/components/features/posts/posts-filters";
import { PostsTable } from "@/components/features/posts/posts-table";
import { loadPostFilters } from "@/components/features/posts/search-params";
import { statusesForTab } from "@/components/features/posts/status-display";
import { PageHeader } from "@/components/features/shell/page-header";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { PLATFORMS, type Platform } from "@/lib/platforms/config";
import { can } from "@/server/auth/authorize";
import { listSocialAccounts } from "@/server/dal/accounts";
import { getMediaByIds } from "@/server/dal/media";
import { listPostsForBrand, type BrandPost } from "@/server/dal/posts";
import { toMediaAssetView } from "@/server/media-views";
import { requireBrand } from "../_lib/require-brand";

/** De-duped union of every attached media id across the listed posts. */
function collectMediaIds(posts: BrandPost[]): string[] {
  const ids = new Set<string>();
  for (const post of posts) {
    for (const variant of Object.values(post.content?.variants ?? {})) {
      for (const id of variant?.mediaIds ?? []) ids.add(id);
    }
  }
  return [...ids];
}

// Thin route (§5): resolve the brand, parse the status tab, scoped DAL reads,
// render. params/searchParams are Promises in Next 16.
export default async function PostsPage({
  params,
  searchParams,
}: {
  params: Promise<{ brandId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { brandId } = await params;
  const { ctx, brand } = await requireBrand(brandId);
  const { status } = await loadPostFilters(searchParams);

  const posts = await listPostsForBrand(ctx, brandId, {
    statuses: statusesForTab(status),
  });

  // The exact media the list references (one org-scoped read) for feed-accurate
  // previews in the schedule dialog + per-platform identities (first connected
  // account's handle/avatar, falling back to the brand logo/name — mirrors the
  // composer/approvals surfaces).
  const [mediaAssets, accounts] = await Promise.all([
    getMediaByIds(ctx, collectMediaIds(posts)).then((rows) =>
      rows.map(toMediaAssetView),
    ),
    listSocialAccounts(ctx, brandId),
  ]);
  const firstAccount = new Map<string, (typeof accounts)[number]>();
  for (const account of accounts) {
    if (!firstAccount.has(account.platform)) {
      firstAccount.set(account.platform, account);
    }
  }
  const identities = {} as Record<Platform, PreviewIdentity>;
  for (const platform of PLATFORMS) {
    const account = firstAccount.get(platform);
    identities[platform] = {
      handle: account?.handle ?? null,
      avatarUrl: account?.avatarUrl ?? brand.logoUrl ?? null,
      name: brand.name,
    } satisfies PreviewIdentity;
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Posts"
        description={`Every post for ${brand.name} — filter by status.`}
        actions={
          <Button
            nativeButton={false}
            render={<Link href={`/brands/${brandId}/composer`} />}
          >
            New post
          </Button>
        }
      />
      <PostsFilters />
      {posts.length === 0 ? (
        <EmptyState
          icon={<FileText className="size-5" />}
          title="No posts here"
          description={
            status === "all"
              ? "Create your first post — it’ll show up here through its whole lifecycle."
              : "No posts match this filter. Try another tab."
          }
          action={
            <Button
              nativeButton={false}
              render={<Link href={`/brands/${brandId}/composer`} />}
            >
              New post
            </Button>
          }
        />
      ) : (
        <PostsTable
          posts={posts}
          brandId={brandId}
          brandName={brand.name}
          timezone={brand.timezone}
          identities={identities}
          mediaAssets={mediaAssets}
          canSchedule={can(ctx, "post:schedule")}
        />
      )}
    </div>
  );
}
