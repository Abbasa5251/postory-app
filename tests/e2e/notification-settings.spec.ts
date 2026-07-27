import { expect, test } from "@playwright/test";
import { seedAuthedOrg, type AuthSeed } from "./helpers/auth-seed";
import { canConnect } from "./helpers/db";

/**
 * Notification settings (F3): the /settings/notifications tab renders the
 * three per-member email toggles (defaults ON — lazy rows), flipping one
 * persists a notification_preferences row scoped to THIS member (asserted by
 * reading the row back over the pg wire, not just the UI), and the state
 * survives a reload.
 */

test.describe("notification settings (F3)", () => {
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

  test("defaults ON; flipping a toggle lazily creates the member's own row and persists", async ({
    context,
    page,
  }) => {
    seed = await seedAuthedOrg();
    await seed.applyTo(context);

    await page.goto("/settings/notifications");
    await expect(page).not.toHaveURL(/\/auth\/sign-in/); // session canary

    // All three toggles render, defaults ON (no row yet — lazy semantics).
    const published = page.getByRole("switch", { name: "Post published" });
    const failed = page.getByRole("switch", { name: "Post failed" });
    const disconnected = page.getByRole("switch", {
      name: "Account disconnected",
    });
    await expect(published).toBeVisible();
    await expect(published).toBeChecked();
    await expect(failed).toBeChecked();
    await expect(disconnected).toBeChecked();

    const before = await seed.query(
      "select 1 as one from notification_preferences where org_id = $1",
      [seed.orgId],
    );
    expect(before).toHaveLength(0);

    // Flip "Post failed" off → the row appears with exactly that toggle off.
    await failed.click();
    await expect(failed).not.toBeChecked();
    await expect
      .poll(async () => {
        const rows = await seed!.query(
          "select member_id, notify_post_published, notify_post_failed, notify_account_disconnected from notification_preferences where org_id = $1",
          [seed!.orgId],
        );
        return rows[0] ?? null;
      })
      .toEqual({
        member_id: seed.memberId,
        notify_post_published: true,
        notify_post_failed: false,
        notify_account_disconnected: true,
      });

    // Survives a reload (server-fetched prefs, not client state).
    await page.reload();
    await expect(
      page.getByRole("switch", { name: "Post failed" }),
    ).not.toBeChecked();
    await expect(
      page.getByRole("switch", { name: "Post published" }),
    ).toBeChecked();
  });
});
