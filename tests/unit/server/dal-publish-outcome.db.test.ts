import { afterEach, describe, expect, it } from "vitest";
import { systemCtx } from "../../helpers/ctx";
import { seedAuthedOrg, type AuthSeed } from "../../e2e/helpers/auth-seed";
import { canConnect } from "../../e2e/helpers/db";

/**
 * REAL-DATABASE test for `applyPublishOutcome` (F3) — the one behavior the
 * mock-level authz suite structurally cannot see: db.batch is a single
 * transaction executing statements sequentially, so the per-platform updates'
 * EXISTS gate observes the posts UPDATE that ran before them. The fable
 * review's B1 found the original read-status gate was false on exactly the
 * success path (platform rows never left 'pending'); this test drives the
 * real neon-http db.batch against local Postgres and reads the rows back.
 *
 * Skips (never fails) when the local stack is down — same contract as the
 * e2e suite (`npm run stack:up && npm run db:migrate`). Seeding reuses the
 * e2e pg-wire helpers; the DAL import is dynamic so @/db/db only initializes
 * when the test actually runs.
 */

const dbUp = await canConnect();

describe.skipIf(!dbUp)(
  "applyPublishOutcome against real Postgres (F3 B1)",
  () => {
    let seed: AuthSeed | undefined;

    afterEach(async () => {
      await seed?.cleanup();
      seed = undefined;
    });

    it("publish_succeed flips the post AND its platform rows in one batch; schedule columns survive; replay no-ops", async () => {
      seed = await seedAuthedOrg({
        brands: [{ timezone: "UTC", platforms: ["instagram"] }],
        posts: [
          {
            status: "SCHEDULED",
            caption: "DB-integration publish outcome",
            scheduledFor: new Date("2026-08-01T09:00:00.000Z"),
            withPlatformRows: true,
          },
        ],
      });
      const postId = seed.postIds[0]!;
      const accountId = seed.accountIdsByBrand[seed.brandIds[0]!]!.instagram!;
      const ctx = systemCtx({ orgId: seed.orgId });

      const { applyPublishOutcome } = await import("@/server/dal/posts");
      const publishedAt = new Date("2026-08-01T09:00:07.000Z");
      const result = await applyPublishOutcome(ctx, {
        postId,
        action: "publish_succeed",
        publishResult: {
          event: "post.published",
          receivedAt: publishedAt.toISOString(),
          platforms: [
            {
              platform: "instagram",
              status: "published",
              publishedUrl: "https://instagram.com/p/int-test",
            },
          ],
        },
        platformOutcomes: [
          {
            socialAccountId: accountId,
            status: "published",
            publishedUrl: "https://instagram.com/p/int-test",
            publishedAt,
          },
        ],
      });
      expect(result).toEqual({ applied: true, status: "PUBLISHED" });

      // The post flipped, the roll-up landed, and the F2 calendar constraint
      // held (scheduled_for/tz/zernio id untouched by the terminal write).
      const [post] = await seed.query<{
        status: string;
        scheduled_for: Date | null;
        scheduled_tz: string | null;
        publish_result: { event: string } | null;
      }>(
        "select status, scheduled_for, scheduled_tz, publish_result from posts where id = $1",
        [postId],
      );
      expect(post!.status).toBe("PUBLISHED");
      // Exact instant, not just non-null: a write that REPLACED the snapshot
      // would still pass a null check (CodeRabbit round 2).
      expect(post!.scheduled_for?.toISOString()).toBe(
        "2026-08-01T09:00:00.000Z",
      );
      expect(post!.scheduled_tz).toBe("UTC");
      expect(post!.publish_result?.event).toBe("post.published");

      // THE B1 assertion: the sibling platform update actually applied in the
      // same transaction as the status flip.
      const [platformRow] = await seed.query<{
        publish_status: string;
        publish_error: string | null;
        published_at: Date | null;
      }>(
        "select publish_status, publish_error, published_at from post_platforms where post_id = $1 and social_account_id = $2",
        [postId, accountId],
      );
      expect(platformRow!.publish_status).toBe("published");
      expect(platformRow!.publish_error).toBeNull();
      expect(platformRow!.published_at?.toISOString()).toBe(
        publishedAt.toISOString(),
      );

      // Replay: the post is terminal → transition() rejects before any write.
      await expect(
        applyPublishOutcome(ctx, {
          postId,
          action: "publish_fail",
          publishResult: {
            event: "post.failed",
            receivedAt: publishedAt.toISOString(),
            platforms: [],
          },
          platformOutcomes: [],
        }),
      ).rejects.toMatchObject({ code: "TRANSITION" });
      const [after] = await seed.query<{ status: string }>(
        "select status from posts where id = $1",
        [postId],
      );
      expect(after!.status).toBe("PUBLISHED");
    });

    it("publish_fail records per-platform errors without touching the schedule snapshot", async () => {
      seed = await seedAuthedOrg({
        brands: [{ timezone: "UTC", platforms: ["instagram"] }],
        posts: [
          {
            status: "SCHEDULED",
            caption: "DB-integration failure outcome",
            scheduledFor: new Date("2026-08-02T09:00:00.000Z"),
            withPlatformRows: true,
          },
        ],
      });
      const postId = seed.postIds[0]!;
      const accountId = seed.accountIdsByBrand[seed.brandIds[0]!]!.instagram!;

      const { applyPublishOutcome } = await import("@/server/dal/posts");
      const result = await applyPublishOutcome(
        systemCtx({ orgId: seed.orgId }),
        {
          postId,
          action: "publish_fail",
          publishResult: {
            event: "post.failed",
            receivedAt: "2026-08-02T09:00:07.000Z",
            platforms: [
              {
                platform: "instagram",
                status: "failed",
                error: "Token expired",
              },
            ],
          },
          platformOutcomes: [
            {
              socialAccountId: accountId,
              status: "failed",
              error: "Token expired",
            },
          ],
        },
      );
      expect(result).toEqual({ applied: true, status: "FAILED" });

      const [platformRow] = await seed.query<{
        publish_status: string;
        publish_error: string | null;
        published_at: Date | null;
      }>(
        "select publish_status, publish_error, published_at from post_platforms where post_id = $1 and social_account_id = $2",
        [postId, accountId],
      );
      expect(platformRow!.publish_status).toBe("failed");
      expect(platformRow!.publish_error).toBe("Token expired");
      expect(platformRow!.published_at).toBeNull();

      const [post] = await seed.query<{
        status: string;
        scheduled_for: Date | null;
      }>("select status, scheduled_for from posts where id = $1", [postId]);
      expect(post!.status).toBe("FAILED");
      expect(post!.scheduled_for?.toISOString()).toBe(
        "2026-08-02T09:00:00.000Z",
      );
    });
  },
);
