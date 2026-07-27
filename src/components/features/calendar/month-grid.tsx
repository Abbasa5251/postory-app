"use client";

import { useDroppable } from "@dnd-kit/core";
import { cn } from "@/lib/utils";
import { isInAnchorMonth, monthGridDays } from "@/lib/calendar-grid";
import type { CalendarPost } from "@/server/dal/posts";
import { DAY_NAMES } from "./calendar-display";
import { DraggablePill } from "./calendar-pill";

/** How many pills a month cell shows before collapsing to "+N more". */
const MAX_PILLS_PER_DAY = 3;

/**
 * The mockup's month grid: 7 columns (`minmax(96px,1fr)`), 1px gridline gaps,
 * ≥112px day cells, muted out-of-month day numbers, today as a filled primary
 * circle, status/platform-colored pills. Each cell is a @dnd-kit drop target
 * (`day:YYYY-MM-DD`); past days are disabled client-side (UX sugar — the
 * server re-validates).
 */
export function MonthGrid({
  anchor,
  today,
  postsByDay,
  showBrandDot,
  canSchedule,
  pendingIds,
  onOpen,
  onShowDay,
}: {
  anchor: string;
  today: string;
  postsByDay: Map<string, CalendarPost[]>;
  showBrandDot: boolean;
  canSchedule: boolean;
  pendingIds: ReadonlySet<string>;
  onOpen: (post: CalendarPost) => void;
  /** "+N more" → the week view of that day. */
  onShowDay: (day: string) => void;
}) {
  const days = monthGridDays(anchor);
  return (
    <div className="overflow-x-auto rounded-xl border">
      <div className="grid min-w-[680px] grid-cols-[repeat(7,minmax(96px,1fr))] gap-px bg-border">
        {DAY_NAMES.map((name) => (
          <div
            key={name}
            className="bg-muted/40 px-2.5 py-2 text-[11px] font-bold tracking-wider text-muted-foreground uppercase"
          >
            {name}
          </div>
        ))}
        {days.map((day) => (
          <MonthDayCell
            key={day}
            day={day}
            inMonth={isInAnchorMonth(day, anchor)}
            isToday={day === today}
            isPast={day < today}
            posts={postsByDay.get(day) ?? []}
            showBrandDot={showBrandDot}
            canSchedule={canSchedule}
            pendingIds={pendingIds}
            onOpen={onOpen}
            onShowDay={onShowDay}
          />
        ))}
      </div>
    </div>
  );
}

function MonthDayCell({
  day,
  inMonth,
  isToday,
  isPast,
  posts,
  showBrandDot,
  canSchedule,
  pendingIds,
  onOpen,
  onShowDay,
}: {
  day: string;
  inMonth: boolean;
  isToday: boolean;
  isPast: boolean;
  posts: CalendarPost[];
  showBrandDot: boolean;
  canSchedule: boolean;
  pendingIds: ReadonlySet<string>;
  onOpen: (post: CalendarPost) => void;
  onShowDay: (day: string) => void;
}) {
  const { setNodeRef, isOver } = useDroppable({
    id: `day:${day}`,
    data: { day },
    disabled: isPast,
  });
  const overflow = posts.length - MAX_PILLS_PER_DAY;
  const dayNumber = Number(day.slice(8));

  return (
    <div
      ref={setNodeRef}
      data-date={day}
      className={cn(
        "flex min-h-28 flex-col gap-1 bg-card p-1.75 transition-colors hover:bg-muted/20",
        isOver && "bg-primary/5 ring-2 ring-primary/40 ring-inset",
      )}
    >
      <span
        className={cn(
          "flex size-5.5 items-center justify-center rounded-full text-xs font-semibold",
          isToday
            ? "bg-primary text-primary-foreground"
            : inMonth
              ? "text-muted-foreground"
              : "text-muted-foreground/50",
        )}
      >
        {dayNumber}
      </span>
      {/* Real posts on out-of-month cells still render (dimmed) — hiding a
          scheduled post would read as silently dropped. Mockup deviation. */}
      <div
        className={cn("flex min-w-0 flex-col gap-1", !inMonth && "opacity-70")}
      >
        {posts.slice(0, MAX_PILLS_PER_DAY).map((post) => (
          <DraggablePill
            key={post.id}
            post={post}
            showBrandDot={showBrandDot}
            draggable={canSchedule && post.status === "SCHEDULED"}
            pending={pendingIds.has(post.id)}
            onOpen={() => onOpen(post)}
          />
        ))}
        {overflow > 0 && (
          <button
            type="button"
            onClick={() => onShowDay(day)}
            className="rounded px-1.5 py-0.5 text-left text-[11px] font-medium text-muted-foreground hover:bg-muted/40"
          >
            +{overflow} more
          </button>
        )}
      </div>
    </div>
  );
}
