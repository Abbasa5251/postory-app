import { expect, test } from "@playwright/test";
import {
  canConnect,
  seedPortalApproval,
  type PortalSeed,
} from "./helpers/portal-seed";

/**
 * E4 client-portal golden path — real browser, no auth (the portal is
 * token-based). Drives the actual magic-link flow against the production build
 * + local Postgres: invalid/revoked links 404, a valid link renders the
 * feed-accurate preview and lets the client approve or request changes, and the
 * post's status actually transitions.
 *
 * Run it: `npm run stack:up && npm run db:migrate`, then `npm run test:e2e`.
 * Skips cleanly (not fails) when Postgres isn't reachable, matching the repo's
 * seeded-DB-gated E2E convention.
 */
test.describe("client portal (E4)", () => {
  let dbUp = false;
  test.beforeAll(async () => {
    dbUp = await canConnect();
  });
  test.beforeEach(() => {
    test.skip(
      !dbUp,
      "Postgres not reachable — run `npm run stack:up && npm run db:migrate`",
    );
  });

  let seed: PortalSeed | undefined;
  test.afterEach(async () => {
    if (seed) {
      await seed.cleanup();
      seed = undefined;
    }
  });

  test("an invalid token shows the invalid-link page", async ({ page }) => {
    await page.goto("/portal/approve/not-a-real-token");
    await expect(
      page.getByRole("heading", { name: /link isn.t available/i }),
    ).toBeVisible();
  });

  test("a valid token renders the preview and approves the post", async ({
    page,
  }) => {
    seed = await seedPortalApproval({ orgName: "E2E Studio" });
    await page.goto(`/portal/approve/${seed.rawToken}`);

    // Agency header + the seeded caption prove the token resolved to the post.
    await expect(page.getByText("E2E Studio")).toBeVisible();
    await expect(page.getByText("E2E portal preview caption")).toBeVisible();

    await page.getByRole("button", { name: /approve this post/i }).click();

    await expect(
      page.getByRole("heading", { name: /post approved/i }),
    ).toBeVisible();
    expect(await seed.getPostStatus()).toBe("APPROVED");
  });

  test("a valid token can request changes with a note", async ({ page }) => {
    seed = await seedPortalApproval();
    await page.goto(`/portal/approve/${seed.rawToken}`);

    await page.getByRole("button", { name: /request changes/i }).click();
    await page
      .getByLabel(/what would you like changed/i)
      .fill("Please tweak the headline.");
    await page.getByRole("button", { name: /send feedback/i }).click();

    await expect(
      page.getByRole("heading", { name: /feedback sent/i }),
    ).toBeVisible();
    expect(await seed.getPostStatus()).toBe("CHANGES_REQUESTED");
  });

  test("an expired token shows the invalid-link page", async ({ page }) => {
    seed = await seedPortalApproval({
      expiresAt: new Date(Date.now() - 60 * 60 * 1000), // expired an hour ago
    });
    await page.goto(`/portal/approve/${seed.rawToken}`);

    await expect(
      page.getByRole("heading", { name: /link isn.t available/i }),
    ).toBeVisible();
    // The post is untouched — an expired link can't drive a transition.
    expect(await seed.getPostStatus()).toBe("CLIENT_REVIEW");
  });

  test("a revoked token shows the invalid-link page", async ({ page }) => {
    seed = await seedPortalApproval();
    await seed.revokeToken();
    await page.goto(`/portal/approve/${seed.rawToken}`);

    await expect(
      page.getByRole("heading", { name: /link isn.t available/i }),
    ).toBeVisible();
    // The post is untouched — a revoked link can't drive a transition.
    expect(await seed.getPostStatus()).toBe("CLIENT_REVIEW");
  });
});
