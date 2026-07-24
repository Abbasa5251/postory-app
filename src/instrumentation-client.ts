import * as Sentry from "@sentry/nextjs";
import { env } from "@/lib/env/client";
import { scrubSentryEvent } from "@/lib/observability/scrub";

// A6 — browser runtime. Auto-loaded by Next.js (instrumentation-client.ts).
// Errors-only: no tracing, no Session Replay (it records tenant DOM — a PII
// risk for a multi-tenant app), no Feedback widget.
const dsn = env.NEXT_PUBLIC_SENTRY_DSN;

Sentry.init({
  dsn,
  enabled: Boolean(dsn),
  tracesSampleRate: 0,
  sendDefaultPii: false,
  // E4/§7: the portal magic-link token is in the browser URL — scrub it (and
  // navigation breadcrumbs) so a client-side error never ships a live token.
  beforeSend: (event) => scrubSentryEvent(event),
});

export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
