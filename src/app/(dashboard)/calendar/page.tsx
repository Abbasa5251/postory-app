import { CalendarDays } from "lucide-react";
import type { PreviewIdentity } from "@/components/features/composer/post-preview";
import { CalendarFilters } from "@/components/features/calendar/calendar-filters";
import { CalendarView } from "@/components/features/calendar/calendar-view";
import { loadCalendarParams } from "@/components/features/calendar/search-params";
import { PageHeader } from "@/components/features/shell/page-header";
import { EmptyState } from "@/components/ui/empty-state";
import { visibleRangeUtc } from "@/lib/calendar-grid";
import { PLATFORMS, type Platform } from "@/lib/platforms/config";
import { utcToWallTime } from "@/lib/timezones";
import { getAuthCtx } from "@/server/auth/context";
import { can } from "@/server/auth/authorize";
import { listSocialAccountsForBrands } from "@/server/dal/accounts";
import { listBrandIdsForMember } from "@/server/dal/brand-members";
import { listBrands } from "@/server/dal/brands";
import { getMediaByIds } from "@/server/dal/media";
import { listPostsForCalendar, type CalendarPost } from "@/server/dal/posts";
import { toMediaAssetView } from "@/server/media-views";

type Identities = Record<Platform, PreviewIdentity>;

/** De-duped union of every attached media id across the visible posts. */
function collectMediaIds(posts: CalendarPost[]): string[] {
  const ids = new Set<string>();
  for (const post of posts) {
    for (const variant of Object.values(post.content?.variants ?? {})) {
      for (const id of variant?.mediaIds ?? []) ids.add(id);
    }
  }
  return [...ids];
}

// Thin route (§5): resolve the member's visible brands, parse nav params,
// one scoped DAL read for the visible range, render. The F2 calendar is the
// single top-level surface (founder call) — visible to every role; brand
// visibility follows the E2 rule (brand_members assignments for all roles,
// the same intersection the approvals queue uses).
export default async function CalendarPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const ctx = await getAuthCtx();
  const params = await loadCalendarParams(searchParams);

  const [assignedIds, allBrands] = await Promise.all([
    listBrandIdsForMember(ctx, ctx.memberId),
    listBrands(ctx),
  ]);
  const assigned = new Set(assignedIds);
  const visible = allBrands.filter((b) => assigned.has(b.id));
  const brandById = new Map(visible.map((b) => [b.id, b]));

  // "Today"/default anchor in the focused brand's tz when one brand is in
  // focus, else UTC (no single correct viewer tz exists server-side).
  const workspace =
    params.workspace && brandById.has(params.workspace)
      ? params.workspace
      : undefined;
  const focusedBrand = workspace
    ? brandById.get(workspace)
    : visible.length === 1
      ? visible[0]
      : undefined;
  const today = utcToWallTime(new Date(), focusedBrand?.timezone ?? "UTC").date;
  const anchor = params.date ?? today;

  // Fetch the whole visible range for ALL calendar statuses — status/platform/
  // workspace filter client-side (shallow URL params), so narrowing the fetch
  // here would leave the client filters with missing data.
  const posts = await listPostsForCalendar(ctx, {
    brandIds: visible.map((b) => b.id),
    ...visibleRangeUtc(params.view, anchor),
  });

  // Feed-accurate dialog previews: the referenced media + per-brand,
  // per-platform identities (first connected account, else the brand) — the
  // approvals-page pattern, bounded by the visible range. The two reads are
  // independent (both derive from `posts` alone), so they run in parallel.
  const postBrandIds = [...new Set(posts.map((p) => p.brandId))];
  const [mediaRows, accounts] = await Promise.all([
    getMediaByIds(ctx, collectMediaIds(posts)),
    listSocialAccountsForBrands(ctx, postBrandIds),
  ]);
  const mediaAssets = mediaRows.map(toMediaAssetView);
  const firstAccount = new Map<string, (typeof accounts)[number]>();
  for (const account of accounts) {
    const key = `${account.brandId}:${account.platform}`;
    if (!firstAccount.has(key)) firstAccount.set(key, account);
  }
  const identitiesByBrand: Record<string, Identities> = {};
  for (const brandId of postBrandIds) {
    const brand = brandById.get(brandId);
    const perPlatform = {} as Identities;
    for (const platformId of PLATFORMS) {
      const account = firstAccount.get(`${brandId}:${platformId}`);
      perPlatform[platformId] = {
        handle: account?.handle ?? null,
        avatarUrl: account?.avatarUrl ?? brand?.logoUrl ?? null,
        name: brand?.name ?? "",
      } satisfies PreviewIdentity;
    }
    identitiesByBrand[brandId] = perPlatform;
  }

  return (
    <div className="flex flex-col">
      <PageHeader
        title="Calendar"
        description={
          focusedBrand
            ? `Everything queued for ${focusedBrand.name}, color-coded by platform and status.`
            : "Everything queued across your brands, color-coded by platform and status."
        }
        actions={
          <CalendarFilters
            brands={visible.map(({ id, name }) => ({ id, name }))}
          />
        }
      />
      {visible.length === 0 ? (
        <EmptyState
          icon={<CalendarDays className="size-5" />}
          title="No brands assigned"
          description="You’re not assigned to any brand yet. An owner or admin can add you from a brand’s Access section."
        />
      ) : (
        <CalendarView
          posts={posts}
          brands={visible.map(({ id, name }) => ({ id, name }))}
          today={today}
          defaultAnchor={anchor}
          mediaAssets={mediaAssets}
          identitiesByBrand={identitiesByBrand}
          canSchedule={can(ctx, "post:schedule")}
        />
      )}
    </div>
  );
}
