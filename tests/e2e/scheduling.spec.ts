import { expect, test } from "@playwright/test";
import { seedAuthedOrg, type AuthSeed } from "./helpers/auth-seed";
import { canConnect } from "./helpers/db";

/**
 * Scheduling (F1) on the per-brand Posts list. The SCHEDULED transition
 * commits synchronously in the DB (the Zernio-create Inngest enqueue is
 * best-effort), so these run without Zernio. Unschedule is only driven for a
 * post whose zernio_post_id is NULL — that path reverts locally with no
 * network; the Zernio-delete path is enqueue-only and out of e2e scope.
 * Brands are seeded with timezone UTC so wall-time → UTC math is exact.
 */

/** Tomorrow as YYYY-MM-DD (UTC) + the exact instant of 09:00Z that day. */
function tomorrowUtc(): { date: string; instant: Date } {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + 1);
  const date = d.toISOString().slice(0, 10);
  return { date, instant: new Date(`${date}T09:00:00.000Z`) };
}

test.describe("scheduling (F1)", () => {
  let dbUp = false;
  let seed: AuthSeed | undefined;

  test.beforeAll(async () => {
    dbUp = await canConnect();
  });

  test.beforeEach(() => {
    test.skip(
      !dbUp,
      "Postgres not reachable — run `npm run stack:up && npm run db:migrate`",
    );
  });

  test.afterEach(async () => {
    await seed?.cleanup();
    seed = undefined;
  });

  test("schedules an APPROVED post at a wall time in the brand timezone", async ({
    context,
    page,
  }) => {
    const caption = "E2E schedule-me caption";
    seed = await seedAuthedOrg({
      brands: [{ timezone: "UTC", platforms: ["instagram"] }],
      posts: [{ status: "APPROVED", caption }],
    });
    await seed.applyTo(context);
    await page.goto(`/brands/${seed.brandIds[0]}/posts?status=ready`);
    await expect(page).not.toHaveURL(/\/auth\/sign-in/); // session canary

    // Ready tab → the row carries the "Ready" badge; clicking opens the dialog.
    const row = page.getByRole("button", { name: caption });
    await expect(row).toContainText("Ready");
    await row.click();

    const { date, instant } = tomorrowUtc();
    await page.getByLabel("Schedule date").fill(date);
    await page.getByLabel("Schedule time").fill("09:00");
    await page.getByRole("button", { name: "Schedule", exact: true }).click();

    await expect(page.getByText("Scheduled.", { exact: true })).toBeVisible({
      timeout: 15_000,
    });
    await expect
      .poll(() => seed!.getPostStatus(seed!.postIds[0]))
      .toBe("SCHEDULED");
    // UTC brand → the stored instant is exactly tomorrow 09:00Z, tz snapshotted.
    const posts = await seed.query<{
      scheduled_for: Date;
      scheduled_tz: string;
    }>("select scheduled_for, scheduled_tz from posts where id = $1", [
      seed.postIds[0],
    ]);
    expect(posts[0].scheduled_tz).toBe("UTC");
    expect(new Date(posts[0].scheduled_for).toISOString()).toBe(
      instant.toISOString(),
    );
    // One post_platforms target row (pending) bound to the seeded account.
    const platforms = await seed.query<{
      publish_status: string;
      social_account_id: string;
    }>(
      "select publish_status, social_account_id from post_platforms where post_id = $1",
      [seed.postIds[0]],
    );
    expect(platforms).toEqual([
      {
        publish_status: "pending",
        social_account_id: seed.accountIdsByBrand[seed.brandIds[0]].instagram,
      },
    ]);
  });

  test("unschedules a stranded SCHEDULED post (no Zernio id) back to APPROVED", async ({
    context,
    page,
  }) => {
    const caption = "E2E unschedule-me caption";
    seed = await seedAuthedOrg({
      brands: [{ timezone: "UTC", platforms: ["instagram"] }],
      posts: [
        {
          status: "SCHEDULED",
          caption,
          scheduledFor: tomorrowUtc().instant,
          withPlatformRows: true,
        },
      ],
    });
    await seed.applyTo(context);
    await page.goto(`/brands/${seed.brandIds[0]}/posts?status=scheduled`);

    await page.getByRole("button", { name: caption }).click();
    await expect(page.getByText(/Scheduled for .+ \(UTC\)/)).toBeVisible();
    await page.getByRole("button", { name: "Unschedule" }).click();

    await expect(
      page.getByText("Unscheduling — it will move back to Ready."),
    ).toBeVisible({ timeout: 15_000 });
    // zernio_post_id is NULL → the action reverts locally (no job round-trip).
    await expect
      .poll(() => seed!.getPostStatus(seed!.postIds[0]))
      .toBe("APPROVED");
    const rows = await seed.query<{
      scheduled_for: Date | null;
      scheduled_tz: string | null;
      platform_rows: string;
    }>(
      `select scheduled_for, scheduled_tz,
              (select count(*) from post_platforms where post_id = p.id) as platform_rows
       from posts p where p.id = $1`,
      [seed.postIds[0]],
    );
    expect(rows[0]).toEqual({
      scheduled_for: null,
      scheduled_tz: null,
      platform_rows: "0",
    });
  });

  test("rejects scheduling when a target platform has no connected account", async ({
    context,
    page,
  }) => {
    const caption = "E2E no-account caption";
    seed = await seedAuthedOrg({
      // Instagram account is connected, but the post targets Facebook.
      brands: [{ timezone: "UTC", platforms: ["instagram"] }],
      posts: [{ status: "APPROVED", caption, targets: ["facebook"] }],
    });
    await seed.applyTo(context);
    await page.goto(`/brands/${seed.brandIds[0]}/posts?status=ready`);

    await page.getByRole("button", { name: caption }).click();
    await page.getByLabel("Schedule date").fill(tomorrowUtc().date);
    await page.getByRole("button", { name: "Schedule", exact: true }).click();

    await expect(
      page.getByText("Connect a Facebook account before scheduling."),
    ).toBeVisible({ timeout: 15_000 });
    expect(await seed.getPostStatus(seed.postIds[0])).toBe("APPROVED");
  });

  test("rejects scheduling in the past", async ({ context, page }) => {
    const caption = "E2E past-time caption";
    seed = await seedAuthedOrg({
      brands: [{ timezone: "UTC", platforms: ["instagram"] }],
      posts: [{ status: "APPROVED", caption }],
    });
    await seed.applyTo(context);
    await page.goto(`/brands/${seed.brandIds[0]}/posts?status=ready`);

    await page.getByRole("button", { name: caption }).click();
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    await page.getByLabel("Schedule date").fill(yesterday);
    await page.getByRole("button", { name: "Schedule", exact: true }).click();

    await expect(page.getByText("Pick a time in the future.")).toBeVisible({
      timeout: 15_000,
    });
    expect(await seed.getPostStatus(seed.postIds[0])).toBe("APPROVED");
  });
});
