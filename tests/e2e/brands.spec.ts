import { expect, test } from "@playwright/test";
import { seedAuthedOrg, type AuthSeed } from "./helpers/auth-seed";
import { canConnect } from "./helpers/db";

/**
 * Brands (B1/B2): create a client workspace from the dashboard empty state,
 * brand settings surfaces, and the F2 calendar placeholder.
 */

test.describe("brands (B1/B2)", () => {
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

  test("creates a brand from the empty dashboard", async ({
    context,
    page,
  }) => {
    seed = await seedAuthedOrg({ brands: [] });
    await seed.applyTo(context);
    await page.goto("/dashboard");
    await expect(page.getByText("No brands yet")).toBeVisible();

    await page.getByRole("button", { name: "New brand" }).click();
    const brandName = "E2E Coffee Roasters";
    await page.getByLabel("Name", { exact: true }).fill(brandName);
    await page.getByRole("button", { name: "Create brand" }).click();

    await expect(page.getByText(`Brand "${brandName}" created`)).toBeVisible({
      timeout: 15_000,
    });
    // Lands on the new brand's dashboard, and the row is org-scoped in the DB.
    await expect(page).toHaveURL(/\/brands\/[0-9a-f-]{36}\/dashboard/);
    const rows = await seed.query<{ name: string; slug: string; tz: string }>(
      "select name, slug, timezone as tz from brands where org_id = $1",
      [seed.orgId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe(brandName);
    expect(rows[0].slug).not.toBe("");
    expect(rows[0].tz).not.toBe("");
  });

  test("brand settings page renders the B1/B2 sections", async ({
    context,
    page,
  }) => {
    seed = await seedAuthedOrg({ brands: [{ name: "E2E Settings Brand" }] });
    await seed.applyTo(context);
    await page.goto(`/brands/${seed.brandIds[0]}/settings`);

    await expect(
      page.getByRole("heading", { name: "Workspace settings" }),
    ).toBeVisible();
    await expect(page.getByText("Workspace", { exact: true })).toBeVisible();
    await expect(page.getByText("Brand voice", { exact: true })).toBeVisible();
    await expect(
      page.getByText("Client contact", { exact: true }),
    ).toBeVisible();
    // Owner sees the member-access section (B5).
    await expect(page.getByText("Access", { exact: true })).toBeVisible();
  });

  test("calendar is the F2 placeholder", async ({ context, page }) => {
    seed = await seedAuthedOrg({ brands: [{}] });
    await seed.applyTo(context);
    await page.goto(`/brands/${seed.brandIds[0]}/calendar`);
    await expect(
      page.getByRole("heading", { name: /Calendar is next on the board/ }),
    ).toBeVisible();
  });
});
