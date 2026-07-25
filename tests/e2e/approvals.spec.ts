import { expect, test } from "@playwright/test";
import {
  seedAuthedOrg,
  seedPortalTokenForPost,
  type AuthSeed,
} from "./helpers/auth-seed";
import { canConnect } from "./helpers/db";

/**
 * Internal approvals (E1/E2) + agency-side client-link management (E4) on the
 * cross-brand /approvals queue. Seeded review posts have created_by NULL — the
 * DAL rejects self-approval (org_settings.allow_self_approval defaults off).
 * "Resend link" is NOT driven: its inngest.send is un-caught and needs the
 * Inngest dev server; "Revoke" is pure DB.
 */

test.describe("approvals (E1/E2/E4)", () => {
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

  test("approves an IN_REVIEW post → APPROVED with a bound approval row", async ({
    context,
    page,
  }) => {
    const caption = "E2E approve-me caption";
    seed = await seedAuthedOrg({
      brands: [{ platforms: ["instagram"] }],
      posts: [{ status: "IN_REVIEW", caption }],
    });
    await seed.applyTo(context);
    await page.goto("/approvals");
    await expect(page).not.toHaveURL(/\/auth\/sign-in/); // session canary

    // The queue card shows the caption + pending pill + inline actions.
    await expect(page.getByText(caption)).toBeVisible();
    await expect(page.getByText("Pending approval")).toBeVisible();
    await page.getByRole("button", { name: "Approve", exact: true }).click();

    await expect(page.getByText("Approved.")).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(() => seed!.getPostStatus(seed!.postIds[0]))
      .toBe("APPROVED");
    // E1: the decision binds to the reviewed version and records the reviewer.
    const approvals = await seed.query<{
      stage: string;
      decision: string;
      matches_version: boolean;
      internal_approved_by: string | null;
    }>(
      `select a.stage, a.decision, a.post_version_id = p.current_version_id as matches_version,
              p.internal_approved_by
       from approvals a join posts p on p.id = a.post_id
       where a.post_id = $1`,
      [seed.postIds[0]],
    );
    expect(approvals).toEqual([
      {
        stage: "internal",
        decision: "approved",
        matches_version: true,
        internal_approved_by: seed.memberId,
      },
    ]);
  });

  test("requests changes with a note → CHANGES_REQUESTED, note lands in the composer banner", async ({
    context,
    page,
  }) => {
    const caption = "E2E change-me caption";
    const note = "Please shorten the hook and add the launch date.";
    seed = await seedAuthedOrg({
      brands: [{ platforms: ["instagram"] }],
      posts: [{ status: "IN_REVIEW", caption }],
    });
    await seed.applyTo(context);
    await page.goto("/approvals");

    // Inline "Request changes" opens the dialog straight into note mode.
    await page.getByRole("button", { name: "Request changes" }).click();
    await expect(
      page.getByRole("heading", { name: "Review post" }),
    ).toBeVisible();
    await page.getByLabel("Change request note").fill(note);
    await page.getByRole("button", { name: "Send request" }).click();

    await expect(page.getByText("Changes requested.")).toBeVisible({
      timeout: 15_000,
    });
    await expect
      .poll(() => seed!.getPostStatus(seed!.postIds[0]))
      .toBe("CHANGES_REQUESTED");
    const rows = await seed.query<{ decision: string; note: string | null }>(
      "select decision, note from approvals where post_id = $1",
      [seed.postIds[0]],
    );
    expect(rows).toEqual([{ decision: "changes_requested", note }]);

    // E1: the creator sees the reviewer note when reopening the draft.
    await page.goto(
      `/brands/${seed.brandIds[0]}/composer?post=${seed.postIds[0]}`,
    );
    const banner = page.getByRole("status");
    await expect(banner).toContainText("Changes requested");
    await expect(banner).toContainText(note);
  });

  test("approving for a client-approval brand routes to CLIENT_REVIEW", async ({
    context,
    page,
  }) => {
    const caption = "E2E client-review caption";
    seed = await seedAuthedOrg({
      brands: [{ platforms: ["instagram"], requiresClientApproval: true }],
      posts: [{ status: "IN_REVIEW", caption }],
    });
    await seed.applyTo(context);
    await page.goto("/approvals");

    await page.getByRole("button", { name: "Approve", exact: true }).click();
    await expect(page.getByText("Approved.")).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(() => seed!.getPostStatus(seed!.postIds[0]))
      .toBe("CLIENT_REVIEW");

    // The refreshed card is read-only, waiting on the client (E4).
    await expect(page.getByText("Waiting on client")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Approve", exact: true }),
    ).toHaveCount(0);
  });

  test("revokes an active client link", async ({ context, page }) => {
    const caption = "E2E revoke-link caption";
    seed = await seedAuthedOrg({
      brands: [{ platforms: ["instagram"], requiresClientApproval: true }],
      posts: [{ status: "CLIENT_REVIEW", caption }],
    });
    await seedPortalTokenForPost(seed.orgId, seed.brandIds[0], seed.postIds[0]);
    await seed.applyTo(context);
    await page.goto("/approvals");

    // CLIENT_REVIEW rows have no inline actions — open via the thumbnail.
    await page.getByRole("button", { name: "Preview post" }).click();
    await expect(page.getByText(/Sent to the client · expires/)).toBeVisible();
    await page.getByRole("button", { name: "Revoke", exact: true }).click();

    await expect(page.getByText("Client link revoked.")).toBeVisible({
      timeout: 15_000,
    });
    await expect
      .poll(async () => {
        const rows = await seed!.query<{ revoked: boolean }>(
          "select revoked_at is not null as revoked from portal_tokens where org_id = $1",
          [seed!.orgId],
        );
        return rows[0]?.revoked;
      })
      .toBe(true);
    // The post itself stays in CLIENT_REVIEW — revoking only kills the link.
    expect(await seed.getPostStatus(seed.postIds[0])).toBe("CLIENT_REVIEW");
  });
});
