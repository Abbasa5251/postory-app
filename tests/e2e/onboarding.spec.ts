import { expect, test } from "@playwright/test";
import { seedAuthedOrg, type AuthSeed } from "./helpers/auth-seed";
import { withClient, canConnect } from "./helpers/db";

/**
 * Onboarding (A5): a signed-in user with no organization is gated to
 * /onboarding and creates their agency org there. Org creation runs the
 * afterCreateOrganization hook (C2/H1 seam) which grants trial credits —
 * DB-only, so it's assertable locally.
 */

test.describe("onboarding (A5)", () => {
  let dbUp = false;
  let seed: AuthSeed | undefined;
  /** Slug of the org the TEST creates through the UI (cleaned up manually —
   * it isn't part of the seed's cascade). */
  let createdOrgSlug: string | undefined;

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
    if (createdOrgSlug) {
      const slug = createdOrgSlug;
      await withClient((c) =>
        c.query("delete from organization where slug = $1", [slug]),
      );
      createdOrgSlug = undefined;
    }
    await seed?.cleanup();
    seed = undefined;
  });

  test("org-less user is gated to onboarding and creates an organization", async ({
    context,
    page,
  }) => {
    seed = await seedAuthedOrg({ withOrg: false });
    await seed.applyTo(context);

    // The dashboard layout gate finds no membership → /onboarding.
    await page.goto("/dashboard");
    await expect(page).toHaveURL(/\/onboarding/);
    await expect(page.getByText("Create your organization")).toBeVisible();

    const orgName = `E2E Onboard ${seed.email.split("@")[0].slice(-6)}`;
    createdOrgSlug = orgName.toLowerCase().replaceAll(" ", "-");
    await page.getByLabel("Organization name").fill(orgName);
    await page.getByRole("button", { name: "Create organization" }).click();

    // organization.create sets the new org active → back through the gate.
    await expect(page).toHaveURL(/\/dashboard/, { timeout: 15_000 });
    await expect(page.getByText("No brands yet")).toBeVisible();

    // DB: org + owner membership + the one-time trial credit grant (C2).
    const rows = await seed.query<{
      org_id: string;
      role: string;
      trial_grants: string;
    }>(
      `select o.id as org_id, m.role,
              (select count(*) from credit_ledger cl
                where cl.org_id = o.id and cl.reason = 'trial_grant' and cl.delta > 0) as trial_grants
       from organization o
       join member m on m.organization_id = o.id and m.user_id = $1
       where o.slug = $2`,
      [seed.userId, createdOrgSlug],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].role).toBe("owner");
    expect(Number(rows[0].trial_grants)).toBe(1);
  });
});
