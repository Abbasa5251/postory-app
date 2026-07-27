import * as z from "zod";

/**
 * Notification-preferences update input (F3). Partial: only the toggles the
 * form flips travel. Deliberately NO member id field — the DAL always writes
 * ctx.memberId, so a member can only ever edit their own row (§7).
 */
export const updateNotificationPrefsSchema = z.object({
  notifyPostPublished: z.boolean().optional(),
  notifyPostFailed: z.boolean().optional(),
  notifyAccountDisconnected: z.boolean().optional(),
});

export type UpdateNotificationPrefsInput = z.infer<
  typeof updateNotificationPrefsSchema
>;

/**
 * A member's resolved toggles — the full shape the DAL returns and the
 * settings UI renders. Lives here (isomorphic) so the client component never
 * imports from src/server (§5 boundaries).
 */
export type NotificationPrefs = Required<UpdateNotificationPrefsInput>;
