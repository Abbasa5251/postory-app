"use client";

import {
  DndContext,
  DragOverlay,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { useQueryStates } from "nuqs";
import { toast } from "sonner";
import { bucketByDay, shiftAnchor } from "@/lib/calendar-grid";
import { wallTimeToUtc, utcToWallTime } from "@/lib/timezones";
import type { MediaAssetView } from "@/components/features/composer/media-types";
import type { CalendarPost } from "@/server/dal/posts";
import { reschedulePost } from "@/server/actions/posts";
import { PostDialog, type Identities } from "../posts/post-dialog";
import { statusesForFilter } from "./calendar-display";
import { CalendarFilters } from "./calendar-filters";
import { CalendarHeader } from "./calendar-header";
import { CalendarLegend } from "./calendar-legend";
import { PillContent } from "./calendar-pill";
import { MonthGrid } from "./month-grid";
import { WeekGrid } from "./week-grid";
import {
  calendarParamParsers,
  type CalendarView as ViewMode,
} from "./search-params";

type PendingMove = { date: string; time: string };

/**
 * The F2 calendar (single top-level surface): month/week views over the
 * member's visible brands, drag-to-reschedule for SCHEDULED posts. Nav state
 * (`view`, `date`) round-trips through the URL with `shallow: false` so the
 * server page refetches the visible range; `status`/`platform`/`workspace`
 * filter the fetched range client-side (`shallow: true`).
 *
 * Drag commit: an optimistic `pendingMoves` override keeps the pill where it
 * was dropped (pulsing) while `reschedulePost` runs; on error it snaps back
 * with a toast; on success the override is cleared once the refreshed server
 * props agree (no one-frame flash). The server re-enforces permission, the
 * future-time rule, and the SCHEDULED CAS — the client checks are UX sugar.
 */
export function CalendarView({
  posts,
  brands,
  today,
  defaultAnchor,
  mediaAssets,
  identitiesByBrand,
  canSchedule,
}: {
  posts: CalendarPost[];
  brands: { id: string; name: string }[];
  /** "Today" as a wall date, computed server-side (no hydration mismatch). */
  today: string;
  defaultAnchor: string;
  mediaAssets: MediaAssetView[];
  identitiesByBrand: Record<string, Identities>;
  canSchedule: boolean;
}) {
  const router = useRouter();
  const [nav, setNav] = useQueryStates(
    { view: calendarParamParsers.view, date: calendarParamParsers.date },
    { shallow: false },
  );
  const [filters] = useQueryStates(
    {
      status: calendarParamParsers.status,
      platform: calendarParamParsers.platform,
      workspace: calendarParamParsers.workspace,
    },
    { shallow: true },
  );
  const anchor = nav.date ?? defaultAnchor;

  const [selected, setSelected] = useState<CalendarPost | null>(null);
  const [dragging, setDragging] = useState<CalendarPost | null>(null);
  const [pendingMoves, setPendingMoves] = useState<Record<string, PendingMove>>(
    {},
  );

  // Drop a stale/hand-edited workspace id (degrade to "all brands").
  const brandIds = useMemo(() => new Set(brands.map((b) => b.id)), [brands]);
  const workspace =
    filters.workspace && brandIds.has(filters.workspace)
      ? filters.workspace
      : undefined;

  // An optimistic override stays live until the refreshed server props agree
  // with it — derived (not cleared in an effect), so there's no one-frame
  // flash back between the action response and the RSC payload landing.
  // Agreement is compared on the INSTANT the move resolves to (the same
  // wallTimeToUtc the action runs, same brand tz) rather than round-tripped
  // wall strings — a DST-gap wall time resolves to a shifted instant, so a
  // string comparison would never converge and the pill would pulse forever.
  // Settled entries linger in state harmlessly; this memo ignores them.
  const activeMoves = useMemo(() => {
    const active: Record<string, PendingMove> = {};
    for (const [postId, move] of Object.entries(pendingMoves)) {
      const post = posts.find((p) => p.id === postId);
      if (!post) continue;
      const moveInstant = wallTimeToUtc(
        move.date,
        move.time,
        post.brandTimezone,
      );
      if (moveInstant.getTime() !== post.scheduledFor.getTime()) {
        active[postId] = move;
      }
    }
    return active;
  }, [posts, pendingMoves]);

  const visiblePosts = useMemo(() => {
    const statuses = statusesForFilter(filters.status);
    return posts
      .filter((post) => {
        if (workspace && post.brandId !== workspace) return false;
        if (statuses && !statuses.includes(post.status)) return false;
        if (
          filters.platform &&
          !(post.content?.targets.includes(filters.platform) ?? false)
        ) {
          return false;
        }
        return true;
      })
      .map((post) => {
        const move = activeMoves[post.id];
        if (!move) return post;
        // Optimistic placement: the pill sits where it was dropped.
        return {
          ...post,
          scheduledFor: wallTimeToUtc(move.date, move.time, post.brandTimezone),
        };
      });
  }, [posts, workspace, filters.status, filters.platform, activeMoves]);

  const postsByDay = useMemo(
    () => bucketByDay(visiblePosts, (post) => post.brandTimezone),
    [visiblePosts],
  );

  // Sub-8px pointer-up stays a click (→ dialog); past that it's a drag.
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
  );

  function onDragStart(event: DragStartEvent) {
    setDragging((event.active.data.current?.post as CalendarPost) ?? null);
  }

  function onDragEnd(event: DragEndEvent) {
    const post = event.active.data.current?.post as CalendarPost | undefined;
    setDragging(null);
    const over = event.over?.data.current as
      { day: string; time?: string } | undefined;
    if (!post || !over) return;

    const wall = utcToWallTime(post.scheduledFor, post.brandTimezone);
    // Month drop keeps the time of day; a week slot sets both.
    const date = over.day;
    const time = over.time ?? wall.time;
    if (date === wall.date && time === wall.time) return;

    setPendingMoves((current) => ({ ...current, [post.id]: { date, time } }));
    void commitMove(post.id, { date, time });
  }

  async function commitMove(postId: string, move: PendingMove) {
    const rollback = () =>
      setPendingMoves((current) => {
        const rest = { ...current };
        delete rest[postId];
        return rest;
      });
    try {
      const result = await reschedulePost({ postId, ...move });
      if (!result.ok) {
        rollback();
        toast.error(result.error.message ?? "Couldn't reschedule this post.");
        return;
      }
      toast.success("Rescheduled.");
      router.refresh();
    } catch {
      rollback();
      toast.error("Something went wrong. Please try again.");
    }
  }

  // The dialog + tz hint need the selected/visible brand's identity.
  const focusedBrand =
    workspace ?? (brands.length === 1 ? brands[0]!.id : undefined);
  const focusedBrandTimezone = focusedBrand
    ? posts.find((p) => p.brandId === focusedBrand)?.brandTimezone
    : undefined;
  const timezoneHint = focusedBrand
    ? `Times shown in ${focusedBrandTimezone ?? "the brand's local time"}`
    : "Times shown in each brand's local time";
  const showBrandDot = !focusedBrand && brands.length > 1;

  const gridProps = {
    anchor,
    today,
    postsByDay,
    showBrandDot,
    canSchedule,
    pendingIds: new Set(Object.keys(activeMoves)),
    onOpen: setSelected,
  };

  return (
    <div>
      <CalendarHeader
        view={nav.view}
        anchor={anchor}
        timezoneHint={timezoneHint}
        composerHref={focusedBrand ? `/brands/${focusedBrand}/composer` : null}
        onShift={(delta) =>
          void setNav({ date: shiftAnchor(nav.view, anchor, delta) })
        }
        onViewChange={(view) => void setNav({ view })}
      />

      <DndContext
        sensors={sensors}
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        onDragCancel={() => setDragging(null)}
      >
        {nav.view === "month" ? (
          <MonthGrid
            {...gridProps}
            onShowDay={(day) => void setNav({ view: "week", date: day })}
          />
        ) : (
          // Now-indicator tz mirrors how `today` was computed: the focused
          // brand's zone, or UTC on the multi-brand view.
          <WeekGrid
            {...gridProps}
            nowTimezone={focusedBrandTimezone ?? "UTC"}
          />
        )}
        <DragOverlay dropAnimation={null}>
          {dragging && (
            <PillContent
              post={dragging}
              showBrandDot={showBrandDot}
              className="shadow-lg"
            />
          )}
        </DragOverlay>
      </DndContext>

      <CalendarLegend />

      <PostDialog
        post={selected}
        brandName={selected?.brandName ?? ""}
        timezone={selected?.brandTimezone ?? "UTC"}
        identities={
          (selected && identitiesByBrand[selected.brandId]) ??
          ({} as Identities)
        }
        mediaAssets={mediaAssets}
        canSchedule={canSchedule}
        onClose={() => setSelected(null)}
        onDone={() => {
          setSelected(null);
          router.refresh();
        }}
      />
    </div>
  );
}

/** Re-exported so the page and view agree on the mode literal type. */
export type { ViewMode };
