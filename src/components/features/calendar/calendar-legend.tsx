import { cn } from "@/lib/utils";
import { CALENDAR_LEGEND } from "./calendar-display";

/** The mockup's legend row: five status dots + labels. Server-safe. */
export function CalendarLegend() {
  return (
    <div
      className="mt-3.5 flex flex-wrap gap-x-4.5 gap-y-2"
      data-calendar-legend
    >
      {CALENDAR_LEGEND.map((entry) => (
        <span
          key={entry.label}
          className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
        >
          <span className={cn("size-2.25 rounded-full", entry.dotClassName)} />
          {entry.label}
        </span>
      ))}
    </div>
  );
}
