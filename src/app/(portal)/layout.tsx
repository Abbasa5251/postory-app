import type { Metadata } from "next";

// Keep tokenized portal links out of search indexes (§7): a leaked link should
// never be crawlable. Applies to the whole (portal) group.
export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

/**
 * Client-portal shell (E4) — the surface external clients (no account) reach via
 * a tokenized magic link. Deliberately minimal and session-less: NO sidebar, no
 * org switcher, no auth. Mobile-first (clients approve from their phone, D2).
 * The agency-branded header is rendered per-page (it knows the brand/org from
 * the resolved token), not here.
 */
export default function PortalLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <div className="min-h-svh bg-muted/40 px-4 py-8 sm:py-12">{children}</div>
  );
}
