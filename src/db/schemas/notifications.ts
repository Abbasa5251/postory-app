import { defineRelationsPart } from "drizzle-orm";
import { boolean, index, pgTable, text, unique } from "drizzle-orm/pg-core";
import { member } from "./auth";
import { orgId, timestamps, uuidV7Pk } from "./_helpers";

/**
 * notification_preferences (F3) — per-member email toggles for the Zernio
 * webhook notifications (post published / post failed / account disconnected).
 *
 * Rows are LAZY: an absent row means all defaults (every toggle ON) — the DAL
 * (dal/notification-prefs.ts) upserts a row only on the member's first change,
 * so seats never need backfilling. A member only ever reads/writes their OWN
 * row (member_id is always taken from ctx, never input).
 */
export const notificationPreferences = pgTable(
  "notification_preferences",
  {
    id: uuidV7Pk(),
    orgId: orgId(),
    // Pure per-seat row — dies with the membership (cascade, like
    // brand_members). member_id ↔ org consistency stays DAL-enforced: a
    // composite FK would need a unique key on the better-auth-owned member
    // table (§6) — same trade-off flagged for brand_members.
    memberId: text("member_id")
      .notNull()
      .references(() => member.id, { onDelete: "cascade" }),
    // F3 webhook-driven emails (defaults ON, mirrored in
    // DEFAULT_NOTIFICATION_PREFS — keep in lockstep).
    notifyPostPublished: boolean("notify_post_published")
      .notNull()
      .default(true),
    notifyPostFailed: boolean("notify_post_failed").notNull().default(true),
    notifyAccountDisconnected: boolean("notify_account_disconnected")
      .notNull()
      .default(true),
    ...timestamps(),
  },
  (t) => [
    // One prefs row per seat; the upsert's conflict target.
    unique("notification_preferences_org_member_key").on(t.orgId, t.memberId),
    index("notification_preferences_org_idx").on(t.orgId),
  ],
);

export const notificationsRelations = defineRelationsPart(
  { notificationPreferences },
  () => ({
    // No RQB traversals yet; keyed so the table is reachable via db.query.
    notificationPreferences: {},
  }),
);
