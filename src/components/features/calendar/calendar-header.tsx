"use client";

import { format } from "date-fns";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { dayToDate } from "@/lib/calendar-grid";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { CalendarView } from "./search-params";

/**
 * The mockup's second header row: ‹ › nav buttons, the period label
 * ("July 2026" / a week range), the Month|Week segmented toggle and the
 * brand-timezone hint. Deliberate mockup deviation: no "New post" button —
 * the composer is brand-scoped and this surface spans brands, so which brand
 * a click would target is ambiguous; creation lives on the brand's
 * Posts/Composer pages (founder call, 2026-07-27).
 */
export function CalendarHeader({
  view,
  anchor,
  timezoneHint,
  onShift,
  onViewChange,
}: {
  view: CalendarView;
  anchor: string;
  timezoneHint: string;
  onShift: (delta: -1 | 1) => void;
  onViewChange: (view: CalendarView) => void;
}) {
  const anchorDate = dayToDate(anchor);
  const label =
    view === "month"
      ? format(anchorDate, "MMMM yyyy")
      : `Week of ${format(anchorDate, "MMM d, yyyy")}`;

  return (
    <div className="mb-3.5 flex flex-wrap items-center gap-3">
      <Button
        type="button"
        variant="outline"
        size="icon-sm"
        aria-label="Previous"
        onClick={() => onShift(-1)}
      >
        <ChevronLeft className="size-4" />
      </Button>
      <span
        className="font-heading text-[17px] font-semibold"
        data-calendar-label
      >
        {label}
      </span>
      <Button
        type="button"
        variant="outline"
        size="icon-sm"
        aria-label="Next"
        onClick={() => onShift(1)}
      >
        <ChevronRight className="size-4" />
      </Button>
      <span className="ml-1.5 text-xs text-muted-foreground">
        {timezoneHint}
      </span>

      <div
        role="group"
        aria-label="Calendar view"
        className="ml-auto flex overflow-hidden rounded-lg border bg-card"
      >
        {(["month", "week"] as const).map((mode) => (
          <button
            key={mode}
            type="button"
            aria-pressed={view === mode}
            onClick={() => onViewChange(mode)}
            className={cn(
              "px-3.5 py-2 text-[12.5px] capitalize first:border-r",
              view === mode
                ? "bg-primary/10 font-semibold text-primary"
                : "font-medium text-muted-foreground hover:bg-muted/40",
            )}
          >
            {mode}
          </button>
        ))}
      </div>
    </div>
  );
}
