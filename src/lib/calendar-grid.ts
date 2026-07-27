import {
  addDays,
  addMonths,
  addWeeks,
  eachDayOfInterval,
  endOfMonth,
  endOfWeek,
  isSameMonth,
  startOfMonth,
  startOfWeek,
} from "date-fns";
import { utcToWallTime } from "@/lib/timezones";

/**
 * Pure calendar-grid math for F2 (isomorphic — no I/O, no server imports).
 * Days travel as `"YYYY-MM-DD"` wall-clock strings everywhere: the grid is a
 * calendar of wall dates, not instants, and each post buckets into a day via
 * its own brand's timezone (`utcToWallTime`). Date objects appear only as
 * date-fns work tokens built from local components — NEVER `new Date("YYYY-MM-DD")`
 * (that parses as UTC midnight and shifts the day in western zones).
 *
 * Weeks start on Sunday (`weekStartsOn: 0`), matching the postory-design
 * calendar mockup's Sun–Sat header.
 */

export type CalendarViewMode = "month" | "week";

const WEEK_STARTS_ON = 0 as const;

/** "YYYY-MM-DD" → a local-component Date work token. Throws on malformed input. */
export function dayToDate(day: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) throw new RangeError(`Invalid calendar day: "${day}".`);
  const [, y, mo, d] = m.map(Number);
  const date = new Date(y, mo - 1, d);
  // Reject silent overflow (e.g. 2026-02-31 → Mar 3): round-trip the components.
  if (
    date.getFullYear() !== y ||
    date.getMonth() !== mo - 1 ||
    date.getDate() !== d
  ) {
    throw new RangeError(`Impossible calendar day: "${day}".`);
  }
  return date;
}

/** Local-component Date work token → "YYYY-MM-DD". */
function dateToDay(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Every day cell of the month grid containing `anchor`: full Sun–Sat weeks
 * from the week of the 1st through the week of the last day — 35 or 42 cells
 * depending on the month (the mockup's 7×N grid).
 */
export function monthGridDays(anchor: string): string[] {
  const d = dayToDate(anchor);
  return eachDayOfInterval({
    start: startOfWeek(startOfMonth(d), { weekStartsOn: WEEK_STARTS_ON }),
    end: endOfWeek(endOfMonth(d), { weekStartsOn: WEEK_STARTS_ON }),
  }).map(dateToDay);
}

/** The 7 days (Sun–Sat) of the week containing `anchor`. */
export function weekDays(anchor: string): string[] {
  const start = startOfWeek(dayToDate(anchor), {
    weekStartsOn: WEEK_STARTS_ON,
  });
  return Array.from({ length: 7 }, (_, i) => dateToDay(addDays(start, i)));
}

/** Is `day` inside `anchor`'s month? (out-of-month cells render muted). */
export function isInAnchorMonth(day: string, anchor: string): boolean {
  return isSameMonth(dayToDate(day), dayToDate(anchor));
}

/** The ‹ › nav: shift the anchor by ±1 month or week. */
export function shiftAnchor(
  view: CalendarViewMode,
  anchor: string,
  delta: -1 | 1,
): string {
  const d = dayToDate(anchor);
  return dateToDay(view === "month" ? addMonths(d, delta) : addWeeks(d, delta));
}

/**
 * Max offset either side of UTC (UTC-12 … UTC+14) — padding the fetch range by
 * this guarantees every brand-local bucket inside the visible grid is covered
 * by one UTC-range query, whatever mix of brand timezones is on screen.
 */
const TZ_PAD_MS = 14 * 60 * 60 * 1000;

/**
 * The UTC fetch range for a visible grid: [first day 00:00 UTC − 14h,
 * day-after-last 00:00 UTC + 14h). The client re-buckets each post by its
 * brand-local wall date and drops anything that falls outside the cells, so
 * over-fetching the fringe is harmless; under-fetching would hide posts.
 */
export function visibleRangeUtc(
  view: CalendarViewMode,
  anchor: string,
): { rangeStartUtc: Date; rangeEndUtc: Date } {
  const days = view === "month" ? monthGridDays(anchor) : weekDays(anchor);
  const first = dayToDate(days[0]!);
  const last = addDays(dayToDate(days[days.length - 1]!), 1);
  const asUtcMidnight = (d: Date) =>
    Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  return {
    rangeStartUtc: new Date(asUtcMidnight(first) - TZ_PAD_MS),
    rangeEndUtc: new Date(asUtcMidnight(last) + TZ_PAD_MS),
  };
}

/**
 * Bucket posts into wall-clock days — each by its OWN timezone (`tzOf`, the
 * brand's current zone) — sorted within a day by wall time. Posts whose bucket
 * isn't a visible cell are simply never looked up by the grid.
 */
export function bucketByDay<T extends { scheduledFor: Date }>(
  posts: readonly T[],
  tzOf: (post: T) => string,
): Map<string, T[]> {
  const byDay = new Map<string, { post: T; time: string }[]>();
  for (const post of posts) {
    const { date, time } = utcToWallTime(post.scheduledFor, tzOf(post));
    const bucket = byDay.get(date);
    if (bucket) bucket.push({ post, time });
    else byDay.set(date, [{ post, time }]);
  }
  const result = new Map<string, T[]>();
  for (const [day, entries] of byDay) {
    entries.sort((a, b) => a.time.localeCompare(b.time));
    result.set(
      day,
      entries.map((e) => e.post),
    );
  }
  return result;
}

export type ChipLayout = {
  /** px from the top of the day column. */
  top: number;
  /** 0-based lane within the chip's overlap cluster. */
  lane: number;
  /** Total lanes in the cluster — width = 1/laneCount of the column. */
  laneCount: number;
};

/**
 * Position point-event chips in a week-view day column (GCal-style): each chip
 * sits at its wall-time offset; chips whose fixed heights would overlap split
 * the column into side-by-side lanes, greedily, per connected overlap cluster.
 * Input is minutes-since-midnight per chip; output is index-aligned with it.
 */
export function layoutDayChips(
  minutesList: readonly number[],
  opts: { hourHeight: number; chipHeight: number },
): ChipLayout[] {
  const order = minutesList
    .map((minutes, index) => ({ minutes, index }))
    .sort((a, b) => a.minutes - b.minutes);
  const layouts: ChipLayout[] = new Array(minutesList.length);

  // laneEnds[i] = bottom edge of the last chip in lane i, within the cluster.
  let laneEnds: number[] = [];
  let cluster: number[] = []; // input indices in the open cluster
  const closeCluster = () => {
    for (const i of cluster) layouts[i]!.laneCount = laneEnds.length;
    laneEnds = [];
    cluster = [];
  };

  for (const { minutes, index } of order) {
    const top = (minutes / 60) * opts.hourHeight;
    // No lane still overlaps this chip → the cluster is done.
    if (laneEnds.length > 0 && laneEnds.every((end) => end <= top)) {
      closeCluster();
    }
    let lane = laneEnds.findIndex((end) => end <= top);
    if (lane === -1) lane = laneEnds.length;
    laneEnds[lane] = top + opts.chipHeight;
    layouts[index] = { top, lane, laneCount: 0 }; // laneCount set at close
    cluster.push(index);
  }
  closeCluster();
  return layouts;
}
