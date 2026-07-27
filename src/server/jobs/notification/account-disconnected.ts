import "server-only";
import { env } from "@/lib/env/server";
import { getSystemCtx } from "@/server/auth/context";
import { getBrandById } from "@/server/dal/brands";
import { getNotificationPrefsForMembers } from "@/server/dal/notification-prefs";
import { listOrgAdminsAndOwners } from "@/server/dal/org";
import { sendAccountDisconnectedEmail } from "@/server/services/email/notification-emails";
import { log } from "@/server/services/observability";
import { inngest } from "../client";
import { accountDisconnectedNotificationEvent } from "../events";

const JOB_NAME = "account/disconnected.notification";

/**
 * Account-disconnected alert fan-out (F3). The Zernio webhook processor
 * resolved the account and emitted this event; here we email the org's
 * owners/admins (accounts are their §7 matrix responsibility), each filtered
 * by their OWN notification_preferences toggle (absent row = ON).
 *
 * Alert-only by design: no social_accounts mutation (B3's reconcile owns
 * health state, F5 owns the reconnect UX). Mirrors post-notification's shape:
 * per-recipient best-effort `step.run` sends, one bad address never blocks
 * the rest.
 */
export const accountDisconnectedJob = inngest.createFunction(
  {
    id: "account-disconnected-notification",
    retries: 2,
    concurrency: { key: "event.data.orgId", limit: 5 },
    triggers: [accountDisconnectedNotificationEvent],
  },
  async ({ event, step }) => {
    const data = event.data;
    const ctx = getSystemCtx(data.orgId, JOB_NAME);

    const prepared = await step.run("prepare", async () => {
      const [brand, admins] = await Promise.all([
        getBrandById(ctx, data.brandId),
        listOrgAdminsAndOwners(ctx),
      ]);
      const prefs = await getNotificationPrefsForMembers(
        ctx,
        admins.map((a) => a.memberId),
      );
      const recipients = admins.filter(
        (a) => prefs.get(a.memberId)?.notifyAccountDisconnected ?? true,
      );
      return { brandName: brand.name, recipients };
    });

    // The brand's Connections surface — where the reconnect lives.
    const accountsUrl = `${env.BETTER_AUTH_URL}/brands/${data.brandId}/accounts`;

    let sent = 0;
    for (const recipient of prepared.recipients) {
      const ok = await step.run(`send-${recipient.memberId}`, async () => {
        try {
          await sendAccountDisconnectedEmail({
            to: recipient.email,
            brandName: prepared.brandName,
            platform: data.platform,
            handle: data.handle,
            reason: data.reason ?? null,
            url: accountsUrl,
          });
          return true;
        } catch (error) {
          // Best-effort: a single bad address / provider blip is logged, not
          // fatal — the rest of the recipients still get their email.
          log.warn("account-disconnected email failed", {
            event: "account.disconnected.send_failed",
            orgId: data.orgId,
            socialAccountId: data.socialAccountId,
            error: error instanceof Error ? error.message : String(error),
          });
          return false;
        }
      });
      if (ok) sent += 1;
    }

    log.info("account-disconnected notifications sent", {
      event: "account.disconnected.notified",
      orgId: data.orgId,
      brandId: data.brandId,
      socialAccountId: data.socialAccountId,
      platform: data.platform,
      recipients: prepared.recipients.length,
      sent,
    });
    return { recipients: prepared.recipients.length, sent };
  },
);
