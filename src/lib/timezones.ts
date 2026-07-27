/**
 * IANA timezone helpers (B1). Isomorphic (no server-only) — the client brand
 * form sources its picker options from `supportedTimeZones`, and the server
 * validation schema rejects anything `isValidTimeZone` refuses (§7: the client
 * is hostile, so the timezone is re-checked server-side).
 */

/**
 * The canonical IANA zone list for the picker. Note: `Intl.supportedValuesOf`
 * omits the bare `"UTC"` alias (it ships `Etc/UTC`), which is why the DB
 * default `"UTC"` is validated via `isValidTimeZone` (below) rather than by
 * membership in this list.
 */
export const supportedTimeZones: readonly string[] =
  Intl.supportedValuesOf("timeZone");

/**
 * Picker options: the canonical IANA zones plus the bare `"UTC"` alias that
 * `Intl.supportedValuesOf` omits — so the browser-tz smart default and the DB
 * `UTC` fallback are always reselectable after clearing the field.
 */
export const timeZoneOptions: string[] = [
  "UTC",
  ...supportedTimeZones.filter((tz) => tz !== "UTC"),
];

/**
 * True if `tz` is a timezone the runtime accepts. Uses `Intl.DateTimeFormat`
 * rather than `supportedTimeZones.includes` so it also accepts valid aliases
 * outside the canonical list — notably the `"UTC"` fallback stored by
 * programmatic inserts. Rejects bogus strings and empty input.
 */
export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== "string" || tz.length === 0) return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * The offset (ms) between wall-clock time in `tz` and UTC at a given instant:
 * `wallClock(instant, tz) - instant`. Negative for zones behind UTC (e.g.
 * America/New_York), positive for zones ahead (e.g. Asia/Kolkata). Used to
 * invert a wall-clock time back to the UTC instant it names in a zone.
 */
function zoneOffsetMs(instant: Date, tz: string): number {
  const w = wallClockParts(instant, tz);
  const wallAsUtc = Date.UTC(
    w.year,
    w.month - 1,
    w.day,
    w.hour,
    w.minute,
    w.second,
  );
  return wallAsUtc - instant.getTime();
}

/**
 * The wall-clock components an instant reads as in `tz`, as numbers. Intl can
 * render midnight as hour "24"; normalized to 0 here so both consumers
 * (zoneOffsetMs, utcToWallTime) agree.
 */
function wallClockParts(
  instant: Date,
  tz: string,
): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const map: Record<string, number> = {};
  for (const p of parts)
    if (p.type !== "literal") map[p.type] = Number(p.value);
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour % 24,
    minute: map.minute,
    second: map.second,
  };
}

/**
 * Inverse of `wallTimeToUtc`: the wall-clock date + time `instant` reads as in
 * an IANA zone, in the exact string shapes the schedule/reschedule actions
 * accept (`YYYY-MM-DD` / `HH:MM`). F2: the calendar buckets each post into a
 * day (and pre-fills a drag's `{date, time}`) with this — the server never
 * trusts a client timezone; it re-derives UTC from these strings against the
 * brand's stored tz (§7). Throws on an invalid timezone.
 */
export function utcToWallTime(
  instant: Date,
  tz: string,
): { date: string; time: string } {
  if (!isValidTimeZone(tz)) throw new RangeError(`Invalid timezone: "${tz}".`);
  const w = wallClockParts(instant, tz);
  const pad = (n: number) => String(n).padStart(2, "0");
  return {
    date: `${w.year}-${pad(w.month)}-${pad(w.day)}`,
    time: `${pad(w.hour)}:${pad(w.minute)}`,
  };
}

/**
 * Convert a wall-clock date + time in an IANA zone to the UTC `Date` it names.
 * F1: the schedule dialog collects a `YYYY-MM-DD` date and `HH:MM` time that
 * the user reads in the brand's timezone; the DB stores UTC `timestamptz`
 * (AGENTS.md §9 — store UTC, schedule with the brand's IANA tz, format at the
 * edge). The publish job hands Zernio this same absolute UTC instant (as an ISO
 * string) plus the brand's IANA zone as metadata — see `CreatePostInput`.
 *
 * The offset is refined once so DST boundaries resolve to a consistent instant.
 * Throws on a malformed date/time or an invalid timezone.
 */
export function wallTimeToUtc(date: string, time: string, tz: string): Date {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const timeMatch = /^(\d{2}):(\d{2})$/.exec(time);
  if (!dateMatch || !timeMatch) {
    throw new RangeError(`Invalid date/time: "${date}" "${time}".`);
  }
  if (!isValidTimeZone(tz)) throw new RangeError(`Invalid timezone: "${tz}".`);

  const [, y, mo, d] = dateMatch.map(Number);
  const [, h, mi] = timeMatch.map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) {
    throw new RangeError(`Out-of-range date/time: "${date}" "${time}".`);
  }

  // Interpret the wall components as if they were UTC, then subtract the zone
  // offset at that (approximate) instant; refine once for DST transitions.
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  // Reject impossible calendar dates that the range check above misses (e.g.
  // 2026-02-31): Date.UTC would silently overflow (→ Mar 3). The client input is
  // hostile (§7), so round-trip the components and fail on any drift.
  const g = new Date(guess);
  if (
    g.getUTCFullYear() !== y ||
    g.getUTCMonth() !== mo - 1 ||
    g.getUTCDate() !== d ||
    g.getUTCHours() !== h ||
    g.getUTCMinutes() !== mi
  ) {
    throw new RangeError(`Impossible calendar date: "${date}" "${time}".`);
  }
  const firstOffset = zoneOffsetMs(new Date(guess), tz);
  let utc = guess - firstOffset;
  const refinedOffset = zoneOffsetMs(new Date(utc), tz);
  if (refinedOffset !== firstOffset) utc = guess - refinedOffset;
  return new Date(utc);
}
