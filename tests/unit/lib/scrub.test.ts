import { describe, expect, it } from "vitest";
import { scrubPortalToken, scrubSentryEvent } from "@/lib/observability/scrub";

/**
 * Portal-token scrubbing (E4, §7). The magic-link token rides the URL, so it
 * must be redacted from any Sentry event / log string before it leaves the
 * process — otherwise it's a replayable credential in the dashboard.
 */
describe("scrubPortalToken", () => {
  it("redacts the token segment, keeps the rest of the URL", () => {
    expect(scrubPortalToken("https://app.test/portal/approve/SECRET123")).toBe(
      "https://app.test/portal/approve/[token]",
    );
    expect(scrubPortalToken("/portal/approve/abc.def?x=1#frag")).toBe(
      "/portal/approve/[token]?x=1#frag",
    );
  });

  it("is idempotent and leaves unrelated URLs untouched", () => {
    expect(scrubPortalToken("/portal/approve/[token]")).toBe(
      "/portal/approve/[token]",
    );
    expect(scrubPortalToken("/approvals?workspace=b1")).toBe(
      "/approvals?workspace=b1",
    );
  });
});

describe("scrubSentryEvent", () => {
  it("scrubs the request URL and navigation breadcrumbs", () => {
    const event = scrubSentryEvent({
      request: { url: "https://app.test/portal/approve/TOKEN" },
      breadcrumbs: [
        {
          data: {
            url: "https://app.test/portal/approve/TOKEN",
            from: "/portal/approve/TOKEN",
            to: "/portal/approve/TOKEN",
          },
        },
        { data: undefined },
      ],
    });
    expect(event.request?.url).toBe("https://app.test/portal/approve/[token]");
    expect(event.breadcrumbs?.[0]?.data?.url).toBe(
      "https://app.test/portal/approve/[token]",
    );
    expect(event.breadcrumbs?.[0]?.data?.from).toBe("/portal/approve/[token]");
    expect(event.breadcrumbs?.[0]?.data?.to).toBe("/portal/approve/[token]");
  });
});
