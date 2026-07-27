"use client";

import { useDroppable } from "@dnd-kit/core";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { layoutDayChips, weekDays } from "@/lib/calendar-grid";
import { utcToWallTime } from "@/lib/timezones";
import type { CalendarPost } from "@/server/dal/posts";
import { DAY_NAMES } from "./calendar-display";
import { DraggablePill } from "./calendar-pill";

/** Week-view geometry: 48px per hour, fixed-height point-event chips. */
const HOUR_HEIGHT = 48;
const CHIP_HEIGHT = 38;
/** Drop slots snap to half hours (the dialog stays the minute-precision path). */
const SLOTS_PER_HOUR = 2;
/** Where the column auto-scrolls on mount (most scheduling is daytime). */
const SCROLL_TO_HOUR = 7;

const HOUR_LABELS = Array.from({ length: 24 }, (_, h) => {
  const twelve = h % 12 === 0 ? 12 : h % 12;
  return `${twelve} ${h < 12 ? "AM" : "PM"}`;
});

/**
 * The F2 week time-grid (not mocked — same visual language as the month grid):
 * a sticky Sun–Sat header over a scrollable 24h × 7-day grid of 30-minute drop
 * slots (`slot:YYYY-MM-DD:HH:mm`), chips absolutely positioned at their
 * brand-local wall time, overlaps split into lanes, a now-indicator on today.
 */
export function WeekGrid({
  anchor,
  today,
  postsByDay,
  showBrandDot,
  canSchedule,
  pendingIds,
  onOpen,
  nowTimezone,
}: {
  anchor: string;
  today: string;
  postsByDay: Map<string, CalendarPost[]>;
  showBrandDot: boolean;
  canSchedule: boolean;
  pendingIds: ReadonlySet<string>;
  onOpen: (post: CalendarPost) => void;
  /** The zone `today` was computed in — the now-indicator reads it too. */
  nowTimezone: string;
}) {
  const days = weekDays(anchor);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: SCROLL_TO_HOUR * HOUR_HEIGHT });
  }, [anchor]);

  return (
    <div className="overflow-x-auto rounded-xl border">
      <div className="min-w-[680px]">
        {/* Day-name header row (sticky within the outer page scroll). */}
        <div className="grid grid-cols-[3rem_repeat(7,1fr)] border-b bg-muted/40">
          <div />
          {days.map((day, i) => (
            <div
              key={day}
              className="border-l px-2 py-2 text-[11px] font-bold tracking-wider text-muted-foreground uppercase"
            >
              {DAY_NAMES[i]}{" "}
              <span
                className={cn(
                  "ml-1 inline-flex size-5.5 items-center justify-center rounded-full text-xs",
                  day === today && "bg-primary text-primary-foreground",
                )}
              >
                {Number(day.slice(8))}
              </span>
            </div>
          ))}
        </div>
        <div
          ref={scrollRef}
          data-week-scroll
          className="max-h-[70vh] overflow-y-auto"
        >
          <div className="grid grid-cols-[3rem_repeat(7,1fr)]">
            {/* Hour gutter. */}
            <div>
              {HOUR_LABELS.map((label) => (
                <div
                  key={label}
                  style={{ height: HOUR_HEIGHT }}
                  className="pr-1.5 text-right text-[10px] text-muted-foreground"
                >
                  {label}
                </div>
              ))}
            </div>
            {days.map((day) => (
              <WeekDayColumn
                key={day}
                day={day}
                isToday={day === today}
                isPast={day < today}
                posts={postsByDay.get(day) ?? []}
                showBrandDot={showBrandDot}
                canSchedule={canSchedule}
                pendingIds={pendingIds}
                onOpen={onOpen}
                nowTimezone={nowTimezone}
              />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function WeekDayColumn({
  day,
  isToday,
  isPast,
  posts,
  showBrandDot,
  canSchedule,
  pendingIds,
  onOpen,
  nowTimezone,
}: {
  day: string;
  isToday: boolean;
  isPast: boolean;
  posts: CalendarPost[];
  showBrandDot: boolean;
  canSchedule: boolean;
  pendingIds: ReadonlySet<string>;
  onOpen: (post: CalendarPost) => void;
  nowTimezone: string;
}) {
  // Wall-clock minutes per chip, in the post's OWN brand timezone (matches the
  // bucketing), then GCal-style lane layout for overlaps.
  const minutes = posts.map((post) => {
    const { time } = utcToWallTime(post.scheduledFor, post.brandTimezone);
    const [h, m] = time.split(":").map(Number);
    return h! * 60 + m!;
  });
  const layouts = layoutDayChips(minutes, {
    hourHeight: HOUR_HEIGHT,
    chipHeight: CHIP_HEIGHT,
  });

  return (
    <div
      className="relative border-l"
      style={{ height: 24 * HOUR_HEIGHT }}
      data-date={day}
    >
      {Array.from({ length: 24 * SLOTS_PER_HOUR }, (_, i) => {
        const h = Math.floor(i / SLOTS_PER_HOUR);
        const m = (i % SLOTS_PER_HOUR) * (60 / SLOTS_PER_HOUR);
        const time = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
        return (
          <WeekSlot
            key={time}
            day={day}
            time={time}
            disabled={isPast}
            slot={i}
          />
        );
      })}
      {posts.map((post, i) => {
        const layout = layouts[i]!;
        return (
          <div
            key={post.id}
            className="absolute px-0.5"
            style={{
              top: layout.top,
              height: CHIP_HEIGHT,
              left: `${(layout.lane / layout.laneCount) * 100}%`,
              width: `${(1 / layout.laneCount) * 100}%`,
            }}
          >
            <DraggablePill
              post={post}
              showBrandDot={showBrandDot}
              draggable={canSchedule && post.status === "SCHEDULED"}
              pending={pendingIds.has(post.id)}
              onOpen={() => onOpen(post)}
            />
          </div>
        );
      })}
      {isToday && <NowIndicator timezone={nowTimezone} />}
    </div>
  );
}

function WeekSlot({
  day,
  time,
  disabled,
  slot,
}: {
  day: string;
  time: string;
  disabled: boolean;
  slot: number;
}) {
  const { setNodeRef, isOver } = useDroppable({
    id: `slot:${day}:${time}`,
    data: { day, time },
    disabled,
  });
  return (
    <div
      ref={setNodeRef}
      data-slot={`${day}:${time}`}
      style={{ height: HOUR_HEIGHT / SLOTS_PER_HOUR }}
      className={cn(
        // Hour gridline on the top of each full hour's first slot.
        slot % SLOTS_PER_HOUR === 0 && slot > 0 && "border-t",
        isOver && "bg-primary/10 ring-1 ring-primary/40 ring-inset",
      )}
    />
  );
}

/**
 * The current-time line on today's column — mounted-only (no SSR mismatch).
 * "Now" reads in the same zone the grid's `today` was computed in (the focused
 * brand's, or UTC on the multi-brand view), never the viewer's local clock —
 * otherwise the line would sit misaligned against the brand-local chips.
 */
function NowIndicator({ timezone }: { timezone: string }) {
  const [minutes, setMinutes] = useState<number | null>(null);
  useEffect(() => {
    const update = () => {
      const { time } = utcToWallTime(new Date(), timezone);
      const [h, m] = time.split(":").map(Number);
      setMinutes(h! * 60 + m!);
    };
    update();
    const timer = setInterval(update, 60_000);
    return () => clearInterval(timer);
  }, [timezone]);
  if (minutes === null) return null;
  return (
    <div
      className="pointer-events-none absolute right-0 left-0 z-10"
      style={{ top: (minutes / 60) * HOUR_HEIGHT }}
    >
      <div className="relative border-t-2 border-destructive">
        <span className="absolute -top-1 -left-1 size-2 rounded-full bg-destructive" />
      </div>
    </div>
  );
}
