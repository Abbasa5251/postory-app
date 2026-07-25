import { expect, test } from "@playwright/test";
import { seedAuthedOrg, type AuthSeed } from "./helpers/auth-seed";
import { canConnect } from "./helpers/db";

/**
 * Composer (Epic C) golden paths: draft → save, per-platform variants,
 * submit → IN_REVIEW. AI generation (copy/adapt/image) is NOT driven — it
 * needs OpenRouter + a running Inngest worker — the cards are only asserted
 * to render (their unit/job tests cover generation).
 */

test.describe("composer (Epic C)", () => {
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

  test("saves a draft with a per-platform caption", async ({
    context,
    page,
  }) => {
    seed = await seedAuthedOrg({ brands: [{ platforms: ["instagram"] }] });
    await seed.applyTo(context);
    await page.goto(`/brands/${seed.brandIds[0]}/composer`);
    await expect(page).not.toHaveURL(/\/auth\/sign-in/); // session canary

    const chip = page.getByRole("button", { name: "Instagram", exact: true });
    await chip.click();
    await expect(chip).toHaveAttribute("aria-pressed", "true");

    const caption = "E2E composer draft caption";
    await page.getByLabel("Caption for Instagram").fill(caption);
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(page.getByText("Draft saved.")).toBeVisible();

    // The fresh draft becomes addressable (?post=<id>) and lands as DRAFT.
    await expect(page).toHaveURL(/\?post=[0-9a-f-]{36}/);
    const postId = new URL(page.url()).searchParams.get("post");
    const rows = await seed.query<{
      status: string;
      caption: string | null;
    }>(
      `select p.status, v.content->'variants'->'instagram'->>'caption' as caption
       from posts p join post_versions v on v.id = p.current_version_id
       where p.id = $1`,
      [postId],
    );
    expect(rows[0]).toEqual({ status: "DRAFT", caption });
  });

  test("keeps captions independent per platform with per-platform counters", async ({
    context,
    page,
  }) => {
    seed = await seedAuthedOrg({
      brands: [{ platforms: ["instagram", "facebook"] }],
    });
    await seed.applyTo(context);
    await page.goto(`/brands/${seed.brandIds[0]}/composer`);

    await page.getByRole("button", { name: "Instagram", exact: true }).click();
    await page.getByRole("button", { name: "Facebook", exact: true }).click();

    // Instagram tab is active first; write there and check its 2,200 limit.
    await page.getByLabel("Caption for Instagram").fill("insta text");
    await expect(page.getByText("10 / 2,200")).toBeVisible();

    // Switch tabs: Facebook variant is empty and has its own 63,206 limit.
    await page.getByRole("tab", { name: "Facebook" }).click();
    const facebookCaption = page.getByLabel("Caption for Facebook");
    await expect(facebookCaption).toHaveValue("");
    await facebookCaption.fill("fb");
    await expect(page.getByText("2 / 63,206")).toBeVisible();

    // Back to Instagram: its caption survived the tab switch.
    await page.getByRole("tab", { name: "Instagram" }).click();
    await expect(page.getByLabel("Caption for Instagram")).toHaveValue(
      "insta text",
    );
  });

  test("submits an existing draft for approval → IN_REVIEW", async ({
    context,
    page,
  }) => {
    seed = await seedAuthedOrg({
      brands: [{ platforms: ["instagram"] }],
      posts: [{ status: "DRAFT", caption: "E2E submit-for-approval caption" }],
    });
    await seed.applyTo(context);
    await page.goto(
      `/brands/${seed.brandIds[0]}/composer?post=${seed.postIds[0]}`,
    );

    await page.getByRole("button", { name: "Submit for approval" }).click();
    await expect(page.getByText("Submitted for approval.")).toBeVisible({
      timeout: 15_000,
    });
    // E2: submit routes to the cross-brand review queue…
    await expect(page).toHaveURL(/\/approvals/);
    // …and the post is IN_REVIEW in the DB.
    await expect
      .poll(() => seed!.getPostStatus(seed!.postIds[0]))
      .toBe("IN_REVIEW");
  });

  // KNOWN BUG (found by this suite, left for a fix PR — no drive-by fixes in a
  // test task): submitting a NEVER-SAVED draft hangs on "Submitting…" forever.
  // submit() chains saveDraft → rememberNewDraft (history.replaceState) →
  // submitPost, and the second action's POST never dispatches — the router's
  // action queue deadlocks behind the replaceState + the saveDraft
  // revalidatePath refresh of the current route. Submitting a post that
  // already has ?post=<id> in the URL (no replaceState) works, see above.
  test.fixme("submits a brand-new unsaved draft for approval → IN_REVIEW", async ({
    context,
    page,
  }) => {
    seed = await seedAuthedOrg({ brands: [{ platforms: ["instagram"] }] });
    await seed.applyTo(context);
    await page.goto(`/brands/${seed.brandIds[0]}/composer`);

    await page.getByRole("button", { name: "Instagram", exact: true }).click();
    await page
      .getByLabel("Caption for Instagram")
      .fill("E2E fresh-draft submit caption");
    await page.getByRole("button", { name: "Submit for approval" }).click();

    await expect(page.getByText("Submitted for approval.")).toBeVisible({
      timeout: 15_000,
    });
    await expect
      .poll(async () => {
        const rows = await seed!.query<{ status: string }>(
          "select status from posts where org_id = $1",
          [seed!.orgId],
        );
        return rows[0]?.status;
      })
      .toBe("IN_REVIEW");
  });

  test("disables chips for unconnected platforms and gates empty submits", async ({
    context,
    page,
  }) => {
    seed = await seedAuthedOrg({ brands: [{ platforms: ["instagram"] }] });
    await seed.applyTo(context);
    await page.goto(`/brands/${seed.brandIds[0]}/composer`);

    // TikTok has no connected account → its chip is disabled with a hint.
    const tiktok = page.getByRole("button", { name: "TikTok", exact: true });
    await expect(tiktok).toBeDisabled();
    await expect(tiktok).toHaveAttribute(
      "title",
      "Connect this platform first (Connections).",
    );

    // Nothing targeted → both actions disabled.
    await expect(
      page.getByRole("button", { name: "Save draft" }),
    ).toBeDisabled();
    await expect(
      page.getByRole("button", { name: "Submit for approval" }),
    ).toBeDisabled();

    // Targeted but caption empty → save unlocks, submit stays gated.
    await page.getByRole("button", { name: "Instagram", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Save draft" }),
    ).toBeEnabled();
    await expect(
      page.getByRole("button", { name: "Submit for approval" }),
    ).toBeDisabled();
  });

  test("renders the AI assist cards without driving generation", async ({
    context,
    page,
  }) => {
    seed = await seedAuthedOrg({ brands: [{ platforms: ["instagram"] }] });
    await seed.applyTo(context);
    await page.goto(`/brands/${seed.brandIds[0]}/composer`);

    // AI copy/adapt/image cards render (generation itself needs OpenRouter +
    // Inngest and is out of e2e scope). Brief/prompt inputs appear once a
    // platform is targeted.
    await expect(page.getByText("Write once")).toBeVisible();
    await expect(page.getByText("Write it with AI")).toBeVisible();
    await page.getByRole("button", { name: "Instagram", exact: true }).click();
    await expect(page.getByLabel("Brief for AI copy generation")).toBeVisible();
    await expect(
      page.getByLabel("Prompt for AI image generation"),
    ).toBeVisible();
  });

  test("shows the connect-first empty state when the brand has no accounts", async ({
    context,
    page,
  }) => {
    seed = await seedAuthedOrg({ brands: [{ platforms: [] }] });
    await seed.applyTo(context);
    await page.goto(`/brands/${seed.brandIds[0]}/composer`);

    await expect(page.getByText("Connect an account first")).toBeVisible();
    // Renders as a Button wrapping a Link (Base UI `render` prop) → role button.
    const link = page.getByRole("button", { name: "Go to Connections" });
    await expect(link).toBeVisible();
    await link.click();
    await expect(page).toHaveURL(
      new RegExp(`/brands/${seed.brandIds[0]}/accounts`),
    );
  });
});
