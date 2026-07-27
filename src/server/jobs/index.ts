import "server-only";
import { adaptCopyJob } from "./generation/copy.adapt.requested";
import { generateCopyJob } from "./generation/copy.requested";
import { generateImageJob } from "./generation/image.requested";
import { orphanMediaCleanupJob } from "./media/orphan.cleanup";
import { accountDisconnectedJob } from "./notification/account-disconnected";
import { clientReviewJob } from "./notification/client-review";
import { postNotificationJob } from "./notification/post-notification";
import { reschedulePostJob } from "./publishing/reschedule.requested";
import { schedulePostJob } from "./publishing/schedule.requested";
import { unschedulePostJob } from "./publishing/unschedule.requested";
import { healthPing } from "./system/health.ping";
import { zernioWebhookJob } from "./webhooks/zernio.received";

/**
 * The registry of every Inngest function, served at /api/inngest. Add each new
 * job here (AGENTS.md §10: one function per file). Generation/publishing jobs
 * join this list as their epics land (D, F).
 *
 * Scheduled (cron) jobs live here too — `orphanMediaCleanupJob` is the first
 * (weekly, D4). Keep the §10 registry in sync as more schedules land.
 */
export const functions = [
  healthPing,
  generateCopyJob,
  adaptCopyJob,
  generateImageJob,
  orphanMediaCleanupJob,
  postNotificationJob,
  clientReviewJob,
  reschedulePostJob,
  schedulePostJob,
  unschedulePostJob,
  zernioWebhookJob,
  accountDisconnectedJob,
];
