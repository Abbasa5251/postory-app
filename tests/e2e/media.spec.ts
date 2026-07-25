import { expect, test } from "@playwright/test";
import { seedAuthedOrg, type AuthSeed } from "./helpers/auth-seed";
import { canConnect } from "./helpers/db";

/**
 * Media library (D4): presigned upload → record → grid, and delete. Needs the
 * local MinIO (R2 stand-in) from docker-compose in addition to Postgres — the
 * browser PUTs to the presigned URL and recordUpload HEADs the object — so
 * this spec probes MinIO too and skips without it.
 */

const MINIO_HEALTH = "http://localhost:9000/minio/health/live";

/** Smallest valid 1×1 transparent PNG — no fixture file needed. */
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

test.describe("media library (D4)", () => {
  let stackUp = false;
  let seed: AuthSeed | undefined;

  test.beforeAll(async () => {
    const minioUp = await fetch(MINIO_HEALTH)
      .then((r) => r.ok)
      .catch(() => false);
    stackUp = minioUp && (await canConnect());
  });

  test.beforeEach(() => {
    test.skip(
      !stackUp,
      "Postgres + MinIO not reachable — run `npm run stack:up && npm run db:migrate`",
    );
  });

  test.afterEach(async () => {
    await seed?.cleanup();
    seed = undefined;
  });

  test("uploads an image into the library and deletes it again", async ({
    context,
    page,
  }) => {
    seed = await seedAuthedOrg({ brands: [{ platforms: ["instagram"] }] });
    await seed.applyTo(context);
    await page.goto(`/brands/${seed.brandIds[0]}/media`);
    await expect(page).not.toHaveURL(/\/auth\/sign-in/); // session canary
    await expect(
      page.getByRole("heading", { name: "Media library" }),
    ).toBeVisible();

    // Upload via the hidden file input behind "Upload media".
    await page
      .locator('input[type="file"]')
      .setInputFiles({
        name: "e2e.png",
        mimeType: "image/png",
        buffer: PNG_1X1,
      });

    // recordUpload persisted the asset with real object metadata (its HEAD
    // against MinIO succeeded) under the org/brand-scoped key.
    await expect
      .poll(
        async () => {
          const rows = await seed!.query<{ n: string }>(
            "select count(*) as n from media_assets where org_id = $1",
            [seed!.orgId],
          );
          return Number(rows[0].n);
        },
        { timeout: 15_000 },
      )
      .toBe(1);
    const assets = await seed.query<{
      kind: string;
      source: string;
      r2_key: string;
      mime_type: string;
    }>(
      "select kind, source, r2_key, mime_type from media_assets where org_id = $1",
      [seed.orgId],
    );
    expect(assets[0].kind).toBe("image");
    expect(assets[0].source).toBe("upload");
    expect(assets[0].mime_type).toBe("image/png");
    expect(assets[0].r2_key).toContain(seed.brandIds[0]);

    // The grid shows the new asset card with its delete control.
    const deleteButton = page.getByRole("button", { name: "Delete asset" });
    await expect(deleteButton).toBeVisible({ timeout: 15_000 });

    // Delete → confirm → card + row gone.
    await deleteButton.click();
    await expect(page.getByText("Delete this asset?")).toBeVisible();
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(deleteButton).toHaveCount(0, { timeout: 15_000 });
    await expect
      .poll(async () => {
        const rows = await seed!.query<{ n: string }>(
          "select count(*) as n from media_assets where org_id = $1",
          [seed!.orgId],
        );
        return Number(rows[0].n);
      })
      .toBe(0);
  });
});
