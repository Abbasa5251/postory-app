/**
 * Portal-token scrubbing for observability (E4, §7 / ADR-008). A client-portal
 * magic-link token rides the URL path (`/portal/approve/<token>`) — the accepted
 * magic-link tradeoff, bounded by the 14-day expiry — but it must NEVER be
 * durably captured by Sentry or request logs, where it would be a replayable
 * credential readable by anyone with dashboard access. These helpers redact it
 * before an event leaves the process. Isomorphic (browser + node + edge); imports
 * nothing from the server boundary.
 */

// Matches the token segment after /portal/approve/ up to the next / ? # or quote.
const PORTAL_TOKEN_PATH = /\/portal\/approve\/[^/?#\s"']+/g;

/** Replace any portal magic-link token in a string with a placeholder. Idempotent. */
export function scrubPortalToken(value: string): string {
  return value.replace(PORTAL_TOKEN_PATH, "/portal/approve/[token]");
}

/**
 * Sentry `beforeSend` hook: strip portal tokens from the event's request URL and
 * navigation breadcrumbs before it is sent. Loosely typed so one function serves
 * the browser / node / edge SDK event shapes. Returns the same (mutated) event.
 */
export function scrubSentryEvent<
  E extends {
    request?: { url?: string };
    breadcrumbs?: Array<{ data?: Record<string, unknown> }>;
  },
>(event: E): E {
  if (event.request?.url) {
    event.request.url = scrubPortalToken(event.request.url);
  }
  for (const crumb of event.breadcrumbs ?? []) {
    const data = crumb.data;
    if (!data) continue;
    for (const key of ["url", "to", "from"]) {
      const value = data[key];
      if (typeof value === "string") data[key] = scrubPortalToken(value);
    }
  }
  return event;
}
