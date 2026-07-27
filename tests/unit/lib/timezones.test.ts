import { describe, expect, it } from "vitest";
import { isValidTimeZone, utcToWallTime, wallTimeToUtc } from "@/lib/timezones";

/**
 * F1: the schedule dialog collects a wall-clock date + time the user reads in
 * the brand's IANA timezone; `wallTimeToUtc` inverts that to the UTC instant we
 * persist and hand to Zernio. DST boundaries are the tricky part (§9).
 */
describe("wallTimeToUtc", () => {
  it("treats a UTC wall time as itself", () => {
    expect(wallTimeToUtc("2026-07-24", "09:00", "UTC").toISOString()).toBe(
      "2026-07-24T09:00:00.000Z",
    );
  });

  it("shifts a zone behind UTC forward (EDT = UTC-4 in July)", () => {
    // 09:00 in New York (summer, EDT) is 13:00 UTC.
    expect(
      wallTimeToUtc("2026-07-24", "09:00", "America/New_York").toISOString(),
    ).toBe("2026-07-24T13:00:00.000Z");
  });

  it("uses the winter offset (EST = UTC-5) outside DST", () => {
    // 09:00 in New York (winter, EST) is 14:00 UTC.
    expect(
      wallTimeToUtc("2026-01-15", "09:00", "America/New_York").toISOString(),
    ).toBe("2026-01-15T14:00:00.000Z");
  });

  it("shifts a zone ahead of UTC backward (IST = UTC+5:30)", () => {
    expect(
      wallTimeToUtc("2026-07-24", "09:00", "Asia/Kolkata").toISOString(),
    ).toBe("2026-07-24T03:30:00.000Z");
  });

  it("resolves a time just after the spring-forward gap consistently", () => {
    // US DST 2026 begins 2026-03-08 02:00 local (→ 03:00). 03:30 EDT = 07:30 UTC.
    expect(
      wallTimeToUtc("2026-03-08", "03:30", "America/New_York").toISOString(),
    ).toBe("2026-03-08T07:30:00.000Z");
  });

  it("rejects malformed date/time and bad timezones", () => {
    expect(() => wallTimeToUtc("2026/07/24", "09:00", "UTC")).toThrow(
      RangeError,
    );
    expect(() => wallTimeToUtc("2026-07-24", "9:00", "UTC")).toThrow(
      RangeError,
    );
    expect(() => wallTimeToUtc("2026-13-24", "09:00", "UTC")).toThrow(
      RangeError,
    );
    expect(() => wallTimeToUtc("2026-07-24", "25:00", "UTC")).toThrow(
      RangeError,
    );
    expect(() => wallTimeToUtc("2026-07-24", "09:00", "Mars/Phobos")).toThrow(
      RangeError,
    );
  });
});

/**
 * F2: the calendar renders/buckets posts by the wall-clock time they read as in
 * the brand's timezone, and pre-fills a drag's `{date, time}` — `utcToWallTime`
 * is the inverse of `wallTimeToUtc`.
 */
describe("utcToWallTime", () => {
  it("reads a UTC instant as itself in UTC", () => {
    expect(utcToWallTime(new Date("2026-07-24T09:00:00Z"), "UTC")).toEqual({
      date: "2026-07-24",
      time: "09:00",
    });
  });

  it("crosses the date line for a zone behind UTC", () => {
    // 03:00 UTC is still the previous evening in Los Angeles (PDT = UTC-7).
    expect(
      utcToWallTime(new Date("2026-07-24T03:00:00Z"), "America/Los_Angeles"),
    ).toEqual({ date: "2026-07-23", time: "20:00" });
  });

  it("crosses the date line for a zone ahead of UTC", () => {
    // 21:00 UTC is already the next morning in Tokyo (UTC+9).
    expect(
      utcToWallTime(new Date("2026-07-24T21:00:00Z"), "Asia/Tokyo"),
    ).toEqual({ date: "2026-07-25", time: "06:00" });
  });

  it("normalizes midnight (Intl hour-24 quirk) and zero-pads", () => {
    expect(
      utcToWallTime(new Date("2026-07-24T04:00:00Z"), "America/New_York"),
    ).toEqual({ date: "2026-07-24", time: "00:00" });
    expect(utcToWallTime(new Date("2026-07-04T05:05:00Z"), "UTC")).toEqual({
      date: "2026-07-04",
      time: "05:05",
    });
  });

  it("round-trips wallTimeToUtc across DST boundaries", () => {
    // Any wall time that exists in the zone must survive the round trip —
    // incl. just after spring-forward and during the fall-back repeated hour.
    const cases: Array<[string, string, string]> = [
      ["2026-07-24", "09:00", "America/New_York"],
      ["2026-01-15", "09:00", "America/New_York"],
      ["2026-03-08", "03:30", "America/New_York"], // just past the DST gap
      ["2026-11-01", "01:30", "America/New_York"], // fall-back repeated hour
      ["2026-07-24", "23:45", "Asia/Kolkata"],
      ["2026-02-28", "00:00", "UTC"],
    ];
    for (const [date, time, tz] of cases) {
      expect(utcToWallTime(wallTimeToUtc(date, time, tz), tz)).toEqual({
        date,
        time,
      });
    }
  });

  it("rejects an invalid timezone", () => {
    expect(() =>
      utcToWallTime(new Date("2026-07-24T09:00:00Z"), "Mars/Phobos"),
    ).toThrow(RangeError);
  });
});

describe("isValidTimeZone", () => {
  it("accepts canonical zones + the UTC alias, rejects junk", () => {
    expect(isValidTimeZone("America/New_York")).toBe(true);
    expect(isValidTimeZone("UTC")).toBe(true);
    expect(isValidTimeZone("Not/AZone")).toBe(false);
    expect(isValidTimeZone("")).toBe(false);
    expect(isValidTimeZone(undefined)).toBe(false);
  });
});
