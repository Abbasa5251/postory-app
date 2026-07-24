"use client";

import { useQueryStates } from "nuqs";
import { cn } from "@/lib/utils";
import { postFilterParsers } from "./search-params";
import { POST_TAB_LABELS, POST_TABS } from "./status-display";

/**
 * The Posts-list status-tab row (F1, mockup: All / Drafts / Pending / … chips).
 * Tab state lives in the URL via **nuqs** (`useQueryStates`, `shallow: false`)
 * so selecting a tab re-runs the server page's scoped DAL read — no client data
 * fetch; the parser map is shared with the page (search-params.ts). Mirrors the
 * E2 approvals filter pattern, rendered as chips per the mockup.
 */
export function PostsFilters() {
  const [{ status }, setFilters] = useQueryStates(postFilterParsers, {
    shallow: false,
  });

  return (
    <div
      className="flex flex-wrap gap-1.5"
      role="tablist"
      aria-label="Filter posts by status"
    >
      {POST_TABS.map((tab) => {
        const active = status === tab;
        return (
          <button
            key={tab}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => void setFilters({ status: tab })}
            className={cn(
              "rounded-full px-3 py-1 text-sm font-medium transition-colors",
              active
                ? "bg-foreground text-background"
                : "text-muted-foreground hover:bg-accent",
            )}
          >
            {POST_TAB_LABELS[tab]}
          </button>
        );
      })}
    </div>
  );
}
