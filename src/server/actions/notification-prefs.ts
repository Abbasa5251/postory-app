"use server";

import { revalidatePath } from "next/cache";
import { updateNotificationPrefsSchema } from "@/lib/validation/notifications";
import { upsertNotificationPrefs } from "@/server/dal/notification-prefs";
import { withAction } from "./with-action";

/**
 * Update the caller's OWN notification email toggles (F3). Every role holds
 * `notifications:manage`; ownership is structural — the DAL writes
 * ctx.memberId, never input (the schema has no member field). Upsert + audit
 * live in the DAL (§7 steps 4-6); lazy row semantics mean first-change
 * creates the row.
 */
export const updateNotificationPrefs = withAction(
  updateNotificationPrefsSchema,
  "notifications:manage",
  async (data, ctx) => {
    const prefs = await upsertNotificationPrefs(ctx, data);
    revalidatePath("/settings/notifications");
    return prefs;
  },
);
