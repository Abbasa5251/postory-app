import type { PostStatus } from "@/server/domain/post-state";
import type { CalendarStatusFilter } from "./search-params";

/**
 * Calendar display vocabulary (F2) — isomorphic, shared by the server page
 * (filter → status set for the DAL) and the client grid/legend. Colors come
 * from the single-source `STATUS_BADGE` tokens (§4); this module only maps the
 * calendar's filter/legend groupings onto them.
 */

/** Filter → the DAL status subset, or undefined for every calendar status. */
export function statusesForFilter(
  filter: CalendarStatusFilter,
): PostStatus[] | undefined {
  switch (filter) {
    case "scheduled":
      // Same grouping as the Posts list's Scheduled tab (queued or in flight).
      return ["SCHEDULED", "PUBLISHING"];
    case "published":
      return ["PUBLISHED"];
    case "failed":
      return ["FAILED"];
    case "all":
      return undefined;
  }
}

/**
 * The mockup's five legend dots, verbatim (Draft/Pending never carry a
 * scheduled date today, so those pills can't appear yet — the legend still
 * teaches the full status color language the rest of the app uses).
 */
export const CALENDAR_LEGEND = [
  { label: "Draft", dotClassName: "bg-status-draft-foreground" },
  { label: "Pending approval", dotClassName: "bg-status-pending-foreground" },
  { label: "Scheduled", dotClassName: "bg-status-scheduled-foreground" },
  { label: "Published", dotClassName: "bg-status-published-foreground" },
  { label: "Failed", dotClassName: "bg-status-failed-foreground" },
] as const;

/** Sun-first day-name header row (the mockup's SUN … SAT). */
export const DAY_NAMES = [
  "Sun",
  "Mon",
  "Tue",
  "Wed",
  "Thu",
  "Fri",
  "Sat",
] as const;
