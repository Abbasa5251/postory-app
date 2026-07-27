import {
  createLoader,
  createParser,
  parseAsString,
  parseAsStringLiteral,
} from "nuqs/server";
import { PLATFORMS } from "@/lib/platforms/config";

/**
 * Calendar URL search params (F2), owned with **nuqs** — the single source of
 * truth for the query string, shared by the server page (`loadCalendarParams`)
 * and the client view (`useQueryStates`), §4. Mirrors the E2 approvals pattern.
 *
 * `view`/`date` drive the fetched range → the client writes them with
 * `shallow: false` so the RSC page refetches. `status`/`platform`/`workspace`
 * are client-side predicates over the already-fetched range (`shallow: true`).
 * `workspace` is a brand id validated by the page against the member's brand
 * allowlist (a stale/hand-edited id degrades to "all brands"); `date` is a
 * wall-clock day string, NOT parseAsIsoDate (a Date would re-interpret the day
 * at UTC midnight and shift it in western zones).
 */

export const CALENDAR_VIEWS = ["month", "week"] as const;
export type CalendarView = (typeof CALENDAR_VIEWS)[number];

/**
 * The calendar's status filter vocabulary: only statuses that carry a
 * `scheduled_for` ever render, and `scheduled` groups PUBLISHING with
 * SCHEDULED (same grouping as the Posts list's tab).
 */
export const CALENDAR_STATUS_FILTERS = [
  "all",
  "scheduled",
  "published",
  "failed",
] as const;
export type CalendarStatusFilter = (typeof CALENDAR_STATUS_FILTERS)[number];

/** "YYYY-MM-DD" or null — malformed input degrades to null (= today). */
const parseAsDayString = createParser<string>({
  parse: (value) => (/^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null),
  serialize: (value) => value,
});

export const calendarParamParsers = {
  view: parseAsStringLiteral(CALENDAR_VIEWS).withDefault("month"),
  date: parseAsDayString,
  status: parseAsStringLiteral(CALENDAR_STATUS_FILTERS).withDefault("all"),
  platform: parseAsStringLiteral(PLATFORMS),
  workspace: parseAsString,
};

/** Server-side loader — Next 16's `searchParams` is a Promise the loader awaits. */
export const loadCalendarParams = createLoader(calendarParamParsers);
