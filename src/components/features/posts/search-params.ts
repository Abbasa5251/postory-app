import { createLoader, parseAsStringLiteral } from "nuqs/server";
import { POST_TABS } from "./status-display";

/**
 * Per-brand Posts-list URL search params (F1), owned with **nuqs** — the single
 * source of truth for the status-tab query string, shared by the server page
 * (`loadPostFilters`) and the client tab row (`useQueryStates`), §4. Mirrors the
 * D4 media / E2 approvals `search-params.ts` pattern.
 *
 * `status` is one of the fixed tab literals; an invalid/absent value parses to
 * the default "all" (a hand-edited value degrades gracefully).
 */
export const postFilterParsers = {
  status: parseAsStringLiteral(POST_TABS).withDefault("all"),
};

/** Server-side loader — Next 16's `searchParams` is a Promise the loader awaits. */
export const loadPostFilters = createLoader(postFilterParsers);
