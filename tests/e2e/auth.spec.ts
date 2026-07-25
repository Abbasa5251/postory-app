import { expect, test } from "@playwright/test";
import { seedAuthedOrg, type AuthSeed } from "./helpers/auth-seed";
import { canConnect } from "./helpers/db";

/**
 * UI auth flows (Epic A, better-auth-ui pages). These are the ONLY specs that
 * hit /api/auth/sign-* — the prod build rate-limits sign-in at 10/60s and
 * sign-up at 5/60s per IP, and every parallel worker shares one IP — so this
 * file runs serially and stays within a small request budget. Every other
 * spec seeds its session cookie directly (helpers/auth-seed.ts).
 *
 * Sign-up submission is NOT driven: `sendOnSignUp` sends a real Resend email
 * (sandbox sender → delivery to arbitrary addresses fails), and the
 * verification click-through needs an inbox. Covered up to the rendered form.
 */

test.describe.configure({ mode: "serial" });

test.describe("auth (Epic A)", () => {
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

  test("signs in with email + password and lands on the dashboard", async ({
    page,
  }) => {
    const password = "e2e-Passw0rd!x";
    seed = await seedAuthedOrg({ password, brands: [] });

    await page.goto("/auth/sign-in");
    await page.getByLabel(/email/i).fill(seed.email);
    await page.getByLabel(/^password$/i).fill(password);
    await page.getByRole("button", { name: /sign in/i }).click();

    await expect(page).toHaveURL(/\/dashboard/, { timeout: 15_000 });
    await expect(page.getByText("No brands yet")).toBeVisible();
    // A real session row was minted for this user (beyond the seeded one).
    const sessions = await seed.query<{ n: string }>(
      "select count(*) as n from session where user_id = $1",
      [seed.userId],
    );
    expect(Number(sessions[0].n)).toBeGreaterThanOrEqual(2);
  });

  test("rejects a wrong password", async ({ page }) => {
    const password = "e2e-Passw0rd!x";
    seed = await seedAuthedOrg({ password, brands: [] });

    await page.goto("/auth/sign-in");
    await page.getByLabel(/email/i).fill(seed.email);
    await page.getByLabel(/^password$/i).fill("definitely-wrong-1!");
    await page.getByRole("button", { name: /sign in/i }).click();

    await expect(page.getByText(/invalid/i)).toBeVisible({ timeout: 15_000 });
    await expect(page).toHaveURL(/\/auth\/sign-in/);
  });

  test("renders the sign-up form", async ({ page }) => {
    await page.goto("/auth/sign-up");
    await expect(page.getByLabel(/name/i)).toBeVisible();
    await expect(page.getByLabel(/email/i)).toBeVisible();
    await expect(page.getByLabel(/^password$/i)).toBeVisible();
    await expect(page.getByRole("button", { name: /sign up/i })).toBeVisible();
  });
});
