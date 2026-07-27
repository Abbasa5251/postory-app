import { describe, expect, it } from "vitest";
import {
  bucketByDay,
  isInAnchorMonth,
  layoutDayChips,
  monthGridDays,
  shiftAnchor,
  visibleRangeUtc,
  weekDays,
} from "@/lib/calendar-grid";

/**
 * F2 calendar-grid math — pure, no DOM/DB. Sunday-start weeks per the
 * postory-design mockup; days are "YYYY-MM-DD" wall-clock strings.
 */

describe("monthGridDays", () => {
  it("July 2026: Sun Jun 28 → Sat Aug 1 (35 cells, the mockup month)", () => {
    const days = monthGridDays("2026-07-19");
    expect(days).toHaveLength(35);
    expect(days[0]).toBe("2026-06-28");
    expect(days[34]).toBe("2026-08-01");
  });

  it("August 2026 needs 6 weeks (42 cells: Aug 1 is a Saturday)", () => {
    const days = monthGridDays("2026-08-05");
    expect(days).toHaveLength(42);
    expect(days[0]).toBe("2026-07-26");
    expect(days[41]).toBe("2026-09-05");
  });

  it("February of a non-leap year starting on Sunday is exactly 28 cells", () => {
    // Feb 2026: Feb 1 is a Sunday, Feb 28 a Saturday → a perfect 4-week grid.
    const days = monthGridDays("2026-02-10");
    expect(days).toHaveLength(28);
    expect(days[0]).toBe("2026-02-01");
    expect(days[27]).toBe("2026-02-28");
  });

  it("rejects malformed and impossible days", () => {
    expect(() => monthGridDays("2026/07/19")).toThrow(RangeError);
    expect(() => monthGridDays("2026-02-31")).toThrow(RangeError);
  });
});

describe("weekDays / shiftAnchor / isInAnchorMonth", () => {
  it("returns the Sun–Sat week containing the anchor", () => {
    // 2026-07-22 is a Wednesday.
    expect(weekDays("2026-07-22")).toEqual([
      "2026-07-19",
      "2026-07-20",
      "2026-07-21",
      "2026-07-22",
      "2026-07-23",
      "2026-07-24",
      "2026-07-25",
    ]);
  });

  it("shifts by month and by week, both directions", () => {
    expect(shiftAnchor("month", "2026-07-19", 1)).toBe("2026-08-19");
    expect(shiftAnchor("month", "2026-07-19", -1)).toBe("2026-06-19");
    // Month-end clamping: Jan 31 + 1 month → Feb 28.
    expect(shiftAnchor("month", "2026-01-31", 1)).toBe("2026-02-28");
    expect(shiftAnchor("week", "2026-07-19", 1)).toBe("2026-07-26");
    expect(shiftAnchor("week", "2026-01-03", -1)).toBe("2025-12-27");
  });

  it("flags out-of-month cells", () => {
    expect(isInAnchorMonth("2026-07-01", "2026-07-19")).toBe(true);
    expect(isInAnchorMonth("2026-06-28", "2026-07-19")).toBe(false);
    expect(isInAnchorMonth("2026-08-01", "2026-07-19")).toBe(false);
  });
});

describe("visibleRangeUtc", () => {
  it("pads the grid by ±14h so every brand-local bucket is covered", () => {
    const { rangeStartUtc, rangeEndUtc } = visibleRangeUtc(
      "week",
      "2026-07-22",
    );
    // Week Sun Jul 19 – Sat Jul 25 → [Jul 19 00:00Z − 14h, Jul 26 00:00Z + 14h).
    expect(rangeStartUtc.toISOString()).toBe("2026-07-18T10:00:00.000Z");
    expect(rangeEndUtc.toISOString()).toBe("2026-07-26T14:00:00.000Z");
  });

  it("month range spans the full grid incl. out-of-month cells, under the DAL cap", () => {
    const { rangeStartUtc, rangeEndUtc } = visibleRangeUtc(
      "month",
      "2026-08-05",
    );
    expect(rangeStartUtc.toISOString()).toBe("2026-07-25T10:00:00.000Z");
    expect(rangeEndUtc.toISOString()).toBe("2026-09-06T14:00:00.000Z");
    // 42 cells + 28h padding stays well inside listPostsForCalendar's 70-day cap.
    const days = (rangeEndUtc.getTime() - rangeStartUtc.getTime()) / 86_400_000;
    expect(days).toBeLessThan(70);
  });
});

describe("bucketByDay", () => {
  const post = (iso: string, tz: string, id: string) => ({
    id,
    scheduledFor: new Date(iso),
    tz,
  });

  it("buckets each post by its OWN brand timezone", () => {
    // The same instant is Thu evening in LA and Fri morning in Tokyo.
    const posts = [
      post("2026-07-24T03:00:00Z", "America/Los_Angeles", "la"),
      post("2026-07-24T03:00:00Z", "Asia/Tokyo", "tokyo"),
    ];
    const buckets = bucketByDay(posts, (p) => p.tz);
    expect(buckets.get("2026-07-23")?.map((p) => p.id)).toEqual(["la"]);
    expect(buckets.get("2026-07-24")?.map((p) => p.id)).toEqual(["tokyo"]);
  });

  it("sorts within a day by wall-clock time", () => {
    const posts = [
      post("2026-07-24T15:00:00Z", "UTC", "later"),
      post("2026-07-24T09:00:00Z", "UTC", "earlier"),
    ];
    const buckets = bucketByDay(posts, () => "UTC");
    expect(buckets.get("2026-07-24")?.map((p) => p.id)).toEqual([
      "earlier",
      "later",
    ]);
  });
});

describe("layoutDayChips", () => {
  const opts = { hourHeight: 48, chipHeight: 40 };

  it("positions a lone chip at its wall-time offset, full width", () => {
    // 09:30 → 9.5h × 48px.
    expect(layoutDayChips([9 * 60 + 30], opts)).toEqual([
      { top: 456, lane: 0, laneCount: 1 },
    ]);
  });

  it("splits overlapping chips into lanes, index-aligned with the input", () => {
    // 09:00 and 09:30 overlap (40px chip > 24px gap); 14:00 stands alone.
    const layouts = layoutDayChips([9 * 60 + 30, 9 * 60, 14 * 60], opts);
    expect(layouts[1]).toEqual({ top: 432, lane: 0, laneCount: 2 }); // 09:00
    expect(layouts[0]).toEqual({ top: 456, lane: 1, laneCount: 2 }); // 09:30
    expect(layouts[2]).toEqual({ top: 672, lane: 0, laneCount: 1 }); // 14:00
  });

  it("reuses a freed lane inside a chained cluster", () => {
    // 09:00 (lane 0) ends at 432+40=472 ≤ 480 (10:00's top), so 10:00 reuses
    // lane 0 while 09:30 (lane 1) still overlaps — one cluster spans all 3.
    const layouts = layoutDayChips([9 * 60, 9 * 60 + 30, 10 * 60], opts);
    expect(layouts.map((l) => l.lane)).toEqual([0, 1, 0]);
    expect(layouts.every((l) => l.laneCount === 2)).toBe(true);
  });

  it("identical times stack side by side", () => {
    const layouts = layoutDayChips([600, 600, 600], opts);
    expect(layouts.map((l) => l.lane).sort((a, b) => a - b)).toEqual([0, 1, 2]);
    expect(layouts.every((l) => l.laneCount === 3)).toBe(true);
  });

  it("handles an empty day", () => {
    expect(layoutDayChips([], opts)).toEqual([]);
  });
});
