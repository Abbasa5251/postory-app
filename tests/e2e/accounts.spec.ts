import { expect, test } from "@playwright/test";
import { seedAuthedOrg, type AuthSeed } from "./helpers/auth-seed";
import { canConnect } from "./helpers/db";

/**
 * Connections page (B3) — render-only. Connect / Reconnect / Disconnect /
 * Refresh all round-trip the real Zernio API (OAuth or account deletion), so
 * they are not clicked through; seeded rows cover the health-pill states and
 * the connect picker's filtering.
 */

test.describe("accounts / connections (B3)", () => {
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

  test("renders connected + needs_reauth cards with the right affordances", async ({
    context,
    page,
  }) => {
    seed = await seedAuthedOrg({
      brands: [
        {
          platforms: [
            { platform: "instagram", handle: "e2e.insta" },
            {
              platform: "facebook",
              handle: "e2e.page",
              status: "needs_reauth",
            },
          ],
        },
      ],
    });
    await seed.applyTo(context);
    await page.goto(`/brands/${seed.brandIds[0]}/accounts`);
    await expect(page).not.toHaveURL(/\/auth\/sign-in/); // session canary

    await expect(
      page.getByRole("heading", { name: "Connections" }),
    ).toBeVisible();
    await expect(page.getByText("e2e.insta")).toBeVisible();
    await expect(page.getByText("e2e.page")).toBeVisible();
    await expect(page.getByText("Connected", { exact: true })).toBeVisible();
    await expect(page.getByText("Reconnect needed")).toBeVisible();
    await expect(page.getByText("Publishing normally.")).toBeVisible();
    await expect(
      page.getByText("Reconnect to keep posts publishing."),
    ).toBeVisible();
    // Reconnect only on the unhealthy card (one button total).
    await expect(
      page.getByRole("button", { name: "Reconnect now" }),
    ).toHaveCount(1);
  });

  test("connect picker lists only the platforms not yet connected", async ({
    context,
    page,
  }) => {
    seed = await seedAuthedOrg({
      brands: [{ platforms: ["instagram", "facebook"] }],
    });
    await seed.applyTo(context);
    await page.goto(`/brands/${seed.brandIds[0]}/accounts`);

    await page.getByRole("button", { name: "Connect account" }).click();
    const dialog = page.getByRole("alertdialog");
    await expect(
      dialog.getByText("Connect an account", { exact: true }),
    ).toBeVisible();
    // The two connected platforms are filtered out; the other four remain.
    for (const remaining of ["TikTok", "LinkedIn", "Threads", "YouTube"]) {
      await expect(dialog.getByText(remaining)).toBeVisible();
    }
    await expect(dialog.getByText("Instagram")).toHaveCount(0);
    await expect(dialog.getByText("Facebook")).toHaveCount(0);
  });
});
