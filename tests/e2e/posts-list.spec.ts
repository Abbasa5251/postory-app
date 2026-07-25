import { expect, test } from "@playwright/test";
import { seedAuthedOrg, type AuthSeed } from "./helpers/auth-seed";
import { canConnect } from "./helpers/db";

/**
 * Posts list (F1): status tabs re-run the server query via nuqs; rows carry
 * status badges; DRAFT/CHANGES_REQUESTED rows route to the composer, other
 * rows open the preview dialog (read-only unless APPROVED/SCHEDULED).
 */

const CAPTIONS = {
  DRAFT: "E2E list draft",
  CHANGES_REQUESTED: "E2E list changes-requested",
  IN_REVIEW: "E2E list in-review",
  APPROVED: "E2E list approved",
  SCHEDULED: "E2E list scheduled",
  PUBLISHED: "E2E list published",
} as const;
type SeededStatus = keyof typeof CAPTIONS;

test.describe("posts list (F1)", () => {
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

  async function seedAllStatuses() {
    return seedAuthedOrg({
      brands: [{ timezone: "UTC", platforms: ["instagram"] }],
      posts: (Object.keys(CAPTIONS) as SeededStatus[]).map((status) => ({
        status,
        caption: CAPTIONS[status],
        ...(status === "SCHEDULED"
          ? { scheduledFor: new Date(Date.now() + 24 * 60 * 60 * 1000) }
          : {}),
      })),
    });
  }

  test("status tabs filter the table to exactly their statuses", async ({
    context,
    page,
  }) => {
    seed = await seedAllStatuses();
    await seed.applyTo(context);
    await page.goto(`/brands/${seed.brandIds[0]}/posts`);
    await expect(page).not.toHaveURL(/\/auth\/sign-in/); // session canary

    const tabs = page.getByRole("group", { name: "Filter posts by status" });
    const expectOnly = async (visible: SeededStatus[]) => {
      for (const status of Object.keys(CAPTIONS) as SeededStatus[]) {
        const row = page.getByRole("button", { name: CAPTIONS[status] });
        if (visible.includes(status)) await expect(row).toBeVisible();
        else await expect(row).toHaveCount(0);
      }
    };

    // "All" shows everything seeded (ARCHIVED — not seeded — is excluded).
    await expectOnly(Object.keys(CAPTIONS) as SeededStatus[]);

    await tabs.getByRole("button", { name: "Drafts" }).click();
    await expectOnly(["DRAFT", "CHANGES_REQUESTED"]);

    await tabs.getByRole("button", { name: "Pending" }).click();
    await expectOnly(["IN_REVIEW"]);

    await tabs.getByRole("button", { name: "Ready" }).click();
    await expectOnly(["APPROVED"]);

    await tabs.getByRole("button", { name: "Scheduled" }).click();
    await expectOnly(["SCHEDULED"]);

    await tabs.getByRole("button", { name: "Published" }).click();
    await expectOnly(["PUBLISHED"]);

    await tabs.getByRole("button", { name: "Failed" }).click();
    await expectOnly([]);
  });

  test("rows show the status badge and a When only for scheduled/published", async ({
    context,
    page,
  }) => {
    seed = await seedAllStatuses();
    await seed.applyTo(context);
    await page.goto(`/brands/${seed.brandIds[0]}/posts`);

    const badgeFor = (caption: string) =>
      page.getByRole("button", { name: caption });
    await expect(badgeFor(CAPTIONS.DRAFT)).toContainText("Draft");
    await expect(badgeFor(CAPTIONS.CHANGES_REQUESTED)).toContainText(
      "Changes requested",
    );
    await expect(badgeFor(CAPTIONS.IN_REVIEW)).toContainText(
      "Pending approval",
    );
    await expect(badgeFor(CAPTIONS.APPROVED)).toContainText("Ready");
    await expect(badgeFor(CAPTIONS.SCHEDULED)).toContainText("Scheduled");
    await expect(badgeFor(CAPTIONS.PUBLISHED)).toContainText("Published");

    // Only the SCHEDULED row has a real "When" (Intl-formatted, loose match).
    await expect(badgeFor(CAPTIONS.SCHEDULED)).toContainText(
      /[A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2}/,
    );
    await expect(badgeFor(CAPTIONS.APPROVED)).toContainText("—");
  });

  test("a draft row opens the composer prefilled; a published row is read-only", async ({
    context,
    page,
  }) => {
    seed = await seedAllStatuses();
    await seed.applyTo(context);
    await page.goto(`/brands/${seed.brandIds[0]}/posts`);

    // DRAFT → composer with the caption loaded.
    await page.getByRole("button", { name: CAPTIONS.DRAFT }).click();
    await expect(page).toHaveURL(/\/composer\?post=[0-9a-f-]{36}/);
    await expect(page.getByLabel("Caption for Instagram")).toHaveValue(
      CAPTIONS.DRAFT,
    );

    // PUBLISHED → preview dialog, no schedule/unschedule footer.
    await page.goto(`/brands/${seed.brandIds[0]}/posts`);
    await page.getByRole("button", { name: CAPTIONS.PUBLISHED }).click();
    await expect(
      page.getByRole("heading", { name: "Published" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Schedule", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Unschedule", exact: true }),
    ).toHaveCount(0);
  });
});
