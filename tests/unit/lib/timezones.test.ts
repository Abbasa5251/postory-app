import { describe, expect, it } from "vitest";
import { isValidTimeZone, wallTimeToUtc } from "@/lib/timezones";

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

describe("isValidTimeZone", () => {
  it("accepts canonical zones + the UTC alias, rejects junk", () => {
    expect(isValidTimeZone("America/New_York")).toBe(true);
    expect(isValidTimeZone("UTC")).toBe(true);
    expect(isValidTimeZone("Not/AZone")).toBe(false);
    expect(isValidTimeZone("")).toBe(false);
    expect(isValidTimeZone(undefined)).toBe(false);
  });
});
