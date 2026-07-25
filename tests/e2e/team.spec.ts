import { expect, test } from "@playwright/test";
import { seedAuthedOrg, type AuthSeed } from "./helpers/auth-seed";
import { canConnect } from "./helpers/db";

/**
 * Team roster (A4) + per-member brand access (B5.3). Invite SUBMISSION is not
 * driven (it emails via Resend); role changes go through the better-auth org
 * API (no email) and brand access is a pure-DB server action.
 */

test.describe("team & brand access (A4/B5)", () => {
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

  test("roster lists members with roles; invite dialog opens without sending", async ({
    context,
    page,
  }) => {
    seed = await seedAuthedOrg({});
    const creator = await seed.addMember("creator", "E2E Creator");
    const approver = await seed.addMember("approver", "E2E Approver");
    await seed.applyTo(context);
    await page.goto("/organization/members");
    await expect(page).not.toHaveURL(/\/auth\/sign-in/); // session canary

    await expect(page.getByRole("heading", { name: "Team" })).toBeVisible();
    await expect(page.getByText(seed.email)).toBeVisible();
    await expect(page.getByText(creator.email)).toBeVisible();
    await expect(page.getByText(approver.email)).toBeVisible();
    await expect(page.getByText("Owner", { exact: true })).toBeVisible();
    await expect(page.getByText("Creator", { exact: true })).toBeVisible();
    await expect(page.getByText("Approver", { exact: true })).toBeVisible();

    // Invite dialog renders, but is cancelled — submission sends a real email.
    await page.getByRole("button", { name: "Invite teammate" }).click();
    await expect(page.getByLabel(/email/i)).toBeVisible();
    await page.getByRole("button", { name: /cancel/i }).click();
  });

  test("changes a member's role", async ({ context, page }) => {
    seed = await seedAuthedOrg({});
    const creator = await seed.addMember("creator", "E2E Creator");
    await seed.applyTo(context);
    await page.goto("/organization/members");

    await page.getByRole("button", { name: "Change role" }).click();
    await page.getByRole("menuitem", { name: "Approver" }).click();

    await expect(page.getByText("Role updated")).toBeVisible({
      timeout: 15_000,
    });
    await expect
      .poll(async () => {
        const rows = await seed!.query<{ role: string }>(
          "select role from member where id = $1",
          [creator.memberId],
        );
        return rows[0]?.role;
      })
      .toBe("approver");
  });

  test("assigns and unassigns a creator's brand access", async ({
    context,
    page,
  }) => {
    seed = await seedAuthedOrg({
      brands: [{ name: "E2E Access Brand", assignMember: false }],
    });
    const creator = await seed.addMember("creator", "E2E Creator");
    await seed.applyTo(context);
    await page.goto(`/organization/members/${creator.memberId}/access`);

    await expect(
      page.getByRole("heading", { name: "Brand access" }),
    ).toBeVisible();
    // Scoped to main — the sidebar brand switcher also shows the brand name.
    await expect(
      page.getByRole("main").getByText("E2E Access Brand"),
    ).toBeVisible();

    // Assign → brand_members row exists.
    await page.getByRole("button", { name: "Assign" }).click();
    await expect(
      page.getByText("E2E Creator assigned to E2E Access Brand"),
    ).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(async () => {
        const rows = await seed!.query<{ n: string }>(
          "select count(*) as n from brand_members where member_id = $1",
          [creator.memberId],
        );
        return Number(rows[0].n);
      })
      .toBe(1);

    // Unassign → the row is gone again.
    await page.getByRole("button", { name: "Unassign" }).click();
    await expect(
      page.getByText("E2E Creator removed from E2E Access Brand"),
    ).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(async () => {
        const rows = await seed!.query<{ n: string }>(
          "select count(*) as n from brand_members where member_id = $1",
          [creator.memberId],
        );
        return Number(rows[0].n);
      })
      .toBe(0);
  });

  test("non-creator roles show the inert-assignments banner", async ({
    context,
    page,
  }) => {
    seed = await seedAuthedOrg({ brands: [{ assignMember: false }] });
    const approver = await seed.addMember("approver", "E2E Approver");
    await seed.applyTo(context);
    await page.goto(`/organization/members/${approver.memberId}/access`);

    await expect(
      page.getByText("This member sees every brand via their role", {
        exact: false,
      }),
    ).toBeVisible();
  });

  test("a creator cannot open the team page", async ({ context, page }) => {
    seed = await seedAuthedOrg({ role: "creator", brands: [{}] });
    await seed.applyTo(context);
    // notFound() fires mid-stream, so the HTTP status can still be 200 —
    // assert the rendered not-found UI instead.
    await page.goto("/organization/members");
    await expect(
      page.getByRole("heading", { name: "Page not found" }),
    ).toBeVisible();
    await expect(page.getByRole("heading", { name: "Team" })).toHaveCount(0);
  });
});
