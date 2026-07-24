import type { PostStatus } from "@/server/domain/post-state";

/**
 * Posts-list status vocabulary (F1) — isomorphic, shared by the server page
 * (tab → status-set filter) and the client table (status → badge). Matches the
 * postory-design Posts mockup's status tabs + colour tokens (globals.css
 * `--status-*`), with one addition: a **Ready** tab/badge for APPROVED, which
 * the mockup's tab set omits but the schedule flow needs a home for.
 */

export const POST_TABS = [
  "all",
  "drafts",
  "pending",
  "ready",
  "scheduled",
  "published",
  "failed",
] as const;
export type PostTab = (typeof POST_TABS)[number];

export const POST_TAB_LABELS: Record<PostTab, string> = {
  all: "All",
  drafts: "Drafts",
  pending: "Pending",
  ready: "Ready",
  scheduled: "Scheduled",
  published: "Published",
  failed: "Failed",
};

/**
 * The post statuses a tab selects, or `undefined` for "all" (the DAL then
 * excludes only ARCHIVED). Groups mirror the lifecycle (§5): drafts = editable,
 * pending = awaiting a decision, ready = approved-not-yet-scheduled, scheduled =
 * queued/publishing, published/failed = terminal.
 */
export function statusesForTab(tab: PostTab): PostStatus[] | undefined {
  switch (tab) {
    case "drafts":
      return ["DRAFT", "CHANGES_REQUESTED"];
    case "pending":
      return ["IN_REVIEW", "CLIENT_REVIEW"];
    case "ready":
      return ["APPROVED"];
    case "scheduled":
      return ["SCHEDULED", "PUBLISHING"];
    case "published":
      return ["PUBLISHED"];
    case "failed":
      return ["FAILED"];
    case "all":
      return undefined;
  }
}

/** Badge label + colour-token classes per status (the list-row + dialog pill). */
export const STATUS_BADGE: Record<
  PostStatus,
  { label: string; className: string }
> = {
  DRAFT: {
    label: "Draft",
    className: "bg-status-draft text-status-draft-foreground",
  },
  CHANGES_REQUESTED: {
    label: "Changes requested",
    className: "bg-status-draft text-status-draft-foreground",
  },
  IN_REVIEW: {
    label: "Pending approval",
    className: "bg-status-pending text-status-pending-foreground",
  },
  CLIENT_REVIEW: {
    label: "Client review",
    className: "bg-status-pending text-status-pending-foreground",
  },
  APPROVED: {
    label: "Ready",
    className: "bg-primary/10 text-primary",
  },
  SCHEDULED: {
    label: "Scheduled",
    className: "bg-status-scheduled text-status-scheduled-foreground",
  },
  PUBLISHING: {
    label: "Publishing",
    className: "bg-status-scheduled text-status-scheduled-foreground",
  },
  PUBLISHED: {
    label: "Published",
    className: "bg-status-published text-status-published-foreground",
  },
  FAILED: {
    label: "Failed",
    className: "bg-status-failed text-status-failed-foreground",
  },
  ARCHIVED: {
    label: "Archived",
    className: "bg-status-draft text-status-draft-foreground",
  },
};
