import { expect, test, type Locator, type Page } from "@playwright/test";
import { seedAuthedOrg, type AuthSeed } from "./helpers/auth-seed";
import { canConnect } from "./helpers/db";

/**
 * The F2 calendar at /calendar: month render + brand/platform filters +
 * creator brand scoping + drag-reschedule (month keeps time-of-day, a week
 * slot sets both) + guards. The reschedule commits synchronously in the DB
 * (the Zernio PUT is an enqueue-only Inngest job), so these run without
 * Zernio. Brands are UTC so wall-time math is exact, and specs pin the
 * calendar to NEXT month via ?date= so the grid never depends on the run date.
 */

/** Day 15 of next month (UTC) — always in the future, always mid-grid. */
function nextMonth(day: number): { day: string; at09: Date } {
  const now = new Date();
  const d = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, day),
  );
  const dayStr = d.toISOString().slice(0, 10);
  return { day: dayStr, at09: new Date(`${dayStr}T09:00:00.000Z`) };
}

/**
 * Drag a pill onto a drop target. @dnd-kit's PointerSensor needs real
 * intermediate pointermoves (steps > 1) and >8px before it activates.
 * boundingBox() does NOT auto-wait for visibility (it returns null on a
 * still-hydrating element), so both ends are awaited visible first.
 */
async function dragTo(page: Page, source: Locator, target: Locator) {
  await expect(source).toBeVisible();
  await expect(target).toBeVisible();
  const s = (await source.boundingBox())!;
  const t = (await target.boundingBox())!;
  await page.mouse.move(s.x + s.width / 2, s.y + s.height / 2);
  await page.mouse.down();
  await page.mouse.move(s.x + s.width / 2 + 12, s.y + s.height / 2, {
    steps: 3,
  });
  await page.mouse.move(t.x + t.width / 2, t.y + t.height / 2, { steps: 15 });
  await page.mouse.up();
}

test.describe("calendar (F2)", () => {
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

  test("renders the month grid with a pill on the scheduled day + legend", async ({
    context,
    page,
  }) => {
    const caption = "E2E calendar pill";
    const { day, at09 } = nextMonth(15);
    seed = await seedAuthedOrg({
      brands: [{ timezone: "UTC", platforms: ["instagram"] }],
      posts: [
        {
          status: "SCHEDULED",
          caption,
          scheduledFor: at09,
          withPlatformRows: true,
        },
      ],
    });
    await seed.applyTo(context);
    await page.goto(`/calendar?date=${day}`);
    await expect(page).not.toHaveURL(/\/auth\/sign-in/); // session canary

    // The pill sits inside the scheduled day's cell.
    await expect(
      page.locator(`[data-date="${day}"]`).getByText(caption),
    ).toBeVisible();
    // Legend renders all five status dots (mockup).
    const legend = page.locator("[data-calendar-legend]");
    for (const label of [
      "Draft",
      "Pending approval",
      "Scheduled",
      "Published",
      "Failed",
    ]) {
      await expect(legend.getByText(label)).toBeVisible();
    }
    // Single-brand focus → the brand-tz hint.
    await expect(page.getByText("Times shown in UTC")).toBeVisible();
  });

  test("filters by brand (workspace) and platform across two brands", async ({
    context,
    page,
  }) => {
    const { day, at09 } = nextMonth(15);
    seed = await seedAuthedOrg({
      brands: [
        { name: "Brand One", timezone: "UTC", platforms: ["instagram"] },
        { name: "Brand Two", timezone: "UTC", platforms: ["facebook"] },
      ],
      posts: [
        {
          brand: 0,
          status: "SCHEDULED",
          caption: "E2E brand-one post",
          targets: ["instagram"],
          scheduledFor: at09,
          withPlatformRows: true,
        },
        {
          brand: 1,
          status: "SCHEDULED",
          caption: "E2E brand-two post",
          targets: ["facebook"],
          scheduledFor: at09,
          withPlatformRows: true,
        },
      ],
    });
    await seed.applyTo(context);

    await page.goto(`/calendar?date=${day}`);
    await expect(page.getByText("E2E brand-one post")).toBeVisible();
    await expect(page.getByText("E2E brand-two post")).toBeVisible();
    // Multi-brand view → the per-brand-local-time hint.
    await expect(
      page.getByText("Times shown in each brand's local time"),
    ).toBeVisible();

    // Brand filter narrows to one workspace.
    await page.goto(`/calendar?date=${day}&workspace=${seed.brandIds[1]}`);
    await expect(page.getByText("E2E brand-two post")).toBeVisible();
    await expect(page.getByText("E2E brand-one post")).not.toBeVisible();

    // Platform filter narrows by content target.
    await page.goto(`/calendar?date=${day}&platform=instagram`);
    await expect(page.getByText("E2E brand-one post")).toBeVisible();
    await expect(page.getByText("E2E brand-two post")).not.toBeVisible();
  });

  test("a creator sees only their assigned brands", async ({
    context,
    page,
  }) => {
    const { day, at09 } = nextMonth(15);
    seed = await seedAuthedOrg({
      role: "creator",
      brands: [
        { name: "Assigned", timezone: "UTC", platforms: ["instagram"] },
        {
          name: "Unassigned",
          timezone: "UTC",
          platforms: ["instagram"],
          assignMember: false,
        },
      ],
      posts: [
        {
          brand: 0,
          status: "SCHEDULED",
          caption: "E2E assigned post",
          scheduledFor: at09,
          withPlatformRows: true,
        },
        {
          brand: 1,
          status: "SCHEDULED",
          caption: "E2E unassigned post",
          scheduledFor: at09,
          withPlatformRows: true,
        },
      ],
    });
    await seed.applyTo(context);
    await page.goto(`/calendar?date=${day}`);

    await expect(page.getByText("E2E assigned post")).toBeVisible();
    await expect(page.getByText("E2E unassigned post")).not.toBeVisible();
  });

  test("drags a SCHEDULED pill to another month day — same time, new date", async ({
    context,
    page,
  }) => {
    const caption = "E2E drag-me post";
    const from = nextMonth(15);
    const to = nextMonth(17);
    seed = await seedAuthedOrg({
      brands: [{ timezone: "UTC", platforms: ["instagram"] }],
      posts: [
        {
          status: "SCHEDULED",
          caption,
          scheduledFor: from.at09,
          withPlatformRows: true,
        },
      ],
    });
    await seed.applyTo(context);
    await page.goto(`/calendar?date=${from.day}`);

    await dragTo(
      page,
      page.locator(`[data-date="${from.day}"]`).getByText(caption),
      page.locator(`[data-date="${to.day}"]`),
    );

    await expect(page.getByText("Rescheduled.", { exact: true })).toBeVisible({
      timeout: 15_000,
    });
    // The pill now renders in the target cell (optimistic + refreshed).
    await expect(
      page.locator(`[data-date="${to.day}"]`).getByText(caption),
    ).toBeVisible();
    // Month drop keeps the time of day: same 09:00Z, +2 days; tz snapshotted.
    const rows = await seed.query<{
      scheduled_for: Date;
      scheduled_tz: string;
      status: string;
    }>("select scheduled_for, scheduled_tz, status from posts where id = $1", [
      seed.postIds[0],
    ]);
    expect(rows[0].status).toBe("SCHEDULED");
    expect(rows[0].scheduled_tz).toBe("UTC");
    expect(new Date(rows[0].scheduled_for).toISOString()).toBe(
      to.at09.toISOString(),
    );
  });

  test("drags to a week-view slot — sets day AND time", async ({
    context,
    page,
  }) => {
    const caption = "E2E week-drag post";
    // Same-day move (09:00 → 14:00): the anchored week always contains the
    // anchor day, whatever weekday the 15th lands on, and both times sit
    // inside the auto-scrolled (7 AM) viewport — no mid-drag scrolling.
    const from = nextMonth(15);
    seed = await seedAuthedOrg({
      brands: [{ timezone: "UTC", platforms: ["instagram"] }],
      posts: [
        {
          status: "SCHEDULED",
          caption,
          scheduledFor: from.at09,
          withPlatformRows: true,
        },
      ],
    });
    await seed.applyTo(context);
    await page.goto(`/calendar?view=week&date=${from.day}`);

    // Wait for the mount effect's auto-scroll (to 7 AM) before reading drop
    // coordinates — it doubles as a hydration signal, and a scroll firing
    // mid-drag would shift the target slot under the pointer.
    await expect
      .poll(() =>
        page
          .locator("[data-week-scroll]")
          .evaluate((el) => (el as HTMLElement).scrollTop),
      )
      .toBeGreaterThan(0);

    await dragTo(
      page,
      page.getByText(caption),
      page.locator(`[data-slot="${from.day}:14:00"]`),
    );

    await expect(page.getByText("Rescheduled.", { exact: true })).toBeVisible({
      timeout: 15_000,
    });
    const rows = await seed.query<{ scheduled_for: Date }>(
      "select scheduled_for from posts where id = $1",
      [seed.postIds[0]],
    );
    expect(new Date(rows[0].scheduled_for).toISOString()).toBe(
      `${from.day}T14:00:00.000Z`,
    );
  });

  test("guards: PUBLISHED pills don't drag; a plain click opens the dialog", async ({
    context,
    page,
  }) => {
    const published = "E2E published post";
    const { day, at09 } = nextMonth(15);
    const target = nextMonth(17);
    seed = await seedAuthedOrg({
      brands: [{ timezone: "UTC", platforms: ["instagram"] }],
      posts: [{ status: "PUBLISHED", caption: published, scheduledFor: at09 }],
    });
    await seed.applyTo(context);
    await page.goto(`/calendar?date=${day}`);

    // The same gesture that moves a SCHEDULED pill is inert on PUBLISHED.
    await dragTo(
      page,
      page.locator(`[data-date="${day}"]`).getByText(published),
      page.locator(`[data-date="${target.day}"]`),
    );
    await expect(page.getByText("Rescheduled.")).not.toBeVisible();
    const rows = await seed.query<{ scheduled_for: Date }>(
      "select scheduled_for from posts where id = $1",
      [seed.postIds[0]],
    );
    expect(new Date(rows[0].scheduled_for).toISOString()).toBe(
      at09.toISOString(),
    );

    // A sub-activation click opens the preview dialog (read-only: no footer).
    await page.locator(`[data-date="${day}"]`).getByText(published).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(
      page.getByRole("dialog").getByText("Published", { exact: true }),
    ).toBeVisible();
  });
});
