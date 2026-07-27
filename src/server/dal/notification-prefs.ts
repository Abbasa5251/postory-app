import "server-only";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db/db";
import { notificationPreferences } from "@/db/schemas/notifications";
import type { NotificationPrefs } from "@/lib/validation/notifications";
import { ForbiddenError } from "@/server/domain/errors";
import { buildAuditInsert } from "./audit";
import { orgScope } from "./scope";
import type { AuthCtx } from "./types";

export type { NotificationPrefs };

/**
 * Notification preferences DAL (F3) — per-member email toggles for the Zernio
 * webhook notifications. Rows are LAZY: absent row = DEFAULT_NOTIFICATION_PREFS
 * (all ON); the first change upserts. A member only ever touches their OWN row:
 * `member_id` is always `ctx.memberId` — never accepted as input — so the
 * `notifications:manage` permission every role holds can't reach another seat.
 */

/** Keep in lockstep with the column defaults in db/schemas/notifications.ts. */
export const DEFAULT_NOTIFICATION_PREFS: NotificationPrefs = {
  notifyPostPublished: true,
  notifyPostFailed: true,
  notifyAccountDisconnected: true,
};

const PREF_COLUMNS = {
  notifyPostPublished: notificationPreferences.notifyPostPublished,
  notifyPostFailed: notificationPreferences.notifyPostFailed,
  notifyAccountDisconnected: notificationPreferences.notifyAccountDisconnected,
};

/** The requesting member's own prefs (settings page read). */
export async function getNotificationPrefs(
  ctx: AuthCtx,
): Promise<NotificationPrefs> {
  if (ctx.role === "system") {
    // A system ctx has no member; jobs resolve recipients' prefs via
    // getNotificationPrefsForMembers instead.
    throw new ForbiddenError("System context has no notification preferences.");
  }
  const [row] = await db
    .select(PREF_COLUMNS)
    .from(notificationPreferences)
    .where(
      and(
        orgScope(ctx, notificationPreferences),
        eq(notificationPreferences.memberId, ctx.memberId),
      ),
    )
    .limit(1);
  return row ?? DEFAULT_NOTIFICATION_PREFS;
}

/**
 * Fan-out read for the notification jobs (system ctx): memberIds → each
 * member's prefs, with defaults for absent rows. Org-scoped — a cross-org
 * member id resolves to defaults, but it can never be emailed anyway: the
 * recipient sets themselves come from org-scoped resolvers (dal/org.ts).
 */
export async function getNotificationPrefsForMembers(
  ctx: AuthCtx,
  memberIds: string[],
): Promise<Map<string, NotificationPrefs>> {
  const prefs = new Map<string, NotificationPrefs>();
  if (memberIds.length === 0) return prefs;
  const rows = await db
    .select({ memberId: notificationPreferences.memberId, ...PREF_COLUMNS })
    .from(notificationPreferences)
    .where(
      and(
        orgScope(ctx, notificationPreferences),
        inArray(notificationPreferences.memberId, memberIds),
      ),
    );
  for (const id of memberIds) prefs.set(id, DEFAULT_NOTIFICATION_PREFS);
  for (const { memberId, ...row } of rows) prefs.set(memberId, row);
  return prefs;
}

/**
 * Upsert the requesting member's OWN prefs (partial: only the provided
 * toggles change). Atomic with its audit row (dal/audit.ts Case A — the row id
 * is never referenced back). Returns the resulting prefs.
 */
export async function upsertNotificationPrefs(
  ctx: AuthCtx,
  input: Partial<NotificationPrefs>,
): Promise<NotificationPrefs> {
  if (ctx.role === "system") {
    throw new ForbiddenError("System context has no notification preferences.");
  }
  const current = await getNotificationPrefs(ctx);
  const changed = Object.fromEntries(
    Object.entries(input).filter(([, value]) => value !== undefined),
  ) as Partial<NotificationPrefs>;
  // Nothing to change → no write, no audit noise.
  if (Object.keys(changed).length === 0) return current;
  const merged: NotificationPrefs = { ...current, ...changed };
  await db.batch([
    db
      .insert(notificationPreferences)
      .values({
        orgId: ctx.orgId,
        memberId: ctx.memberId,
        ...merged,
      })
      .onConflictDoUpdate({
        target: [
          notificationPreferences.orgId,
          notificationPreferences.memberId,
        ],
        // Only the CHANGED columns — never the read-merge snapshot: two
        // concurrent partial updates would otherwise each write all three
        // toggles from their own stale read, and the last commit would
        // silently revert the other's change (CodeRabbit round 1).
        set: changed,
      }),
    buildAuditInsert(ctx, {
      action: "notification_prefs.update",
      entityType: "notification_preferences",
      entityId: ctx.memberId,
      metadata: { ...changed },
    }),
  ]);
  return merged;
}
