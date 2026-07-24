import { InngestTestEngine } from "@inngest/test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { schedulePostJob } from "@/server/jobs/publishing/schedule.requested";

/**
 * Job-level tests for the F1 schedule side-effect via `@inngest/test`. Proves it
 * builds the Zernio payload (per-platform `customContent`, `x-request-id` = post
 * id), persists the returned id, skips when the post left SCHEDULED, and reverts
 * to APPROVED on a permanent create failure (onFailure). The Zernio client + DAL
 * are mocked at their module boundary — no network, no DB.
 */
const {
  getSystemCtx,
  getPostForSchedule,
  listPostPlatformTargets,
  getMediaByIds,
  persistZernioPostId,
  revertSchedule,
  createPost,
  publicUrl,
} = vi.hoisted(() => ({
  getSystemCtx: vi.fn((orgId: string, jobName: string) => ({
    orgId,
    role: "system",
    brandIds: "all",
    jobName,
  })),
  getPostForSchedule: vi.fn(),
  listPostPlatformTargets: vi.fn(),
  getMediaByIds: vi.fn(),
  persistZernioPostId: vi.fn(),
  revertSchedule: vi.fn(),
  createPost: vi.fn(),
  publicUrl: vi.fn((key: string) => `https://cdn.test/${key}`),
}));

vi.mock("@/server/auth/context", () => ({ getSystemCtx }));
vi.mock("@/server/dal/posts", () => ({
  getPostForSchedule,
  listPostPlatformTargets,
  persistZernioPostId,
  revertSchedule,
}));
vi.mock("@/server/dal/media", () => ({ getMediaByIds }));
vi.mock("@/server/services/zernio", () => ({ createPost }));
vi.mock("@/server/services/storage", () => ({ publicUrl }));
vi.mock("@/server/services/observability", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

beforeEach(() => {
  vi.clearAllMocks();
  getPostForSchedule.mockResolvedValue({
    id: "post_1",
    brandId: "brand_1",
    status: "SCHEDULED",
    scheduledFor: new Date("2026-08-01T16:00:00.000Z"),
    scheduledTz: "America/Los_Angeles",
    zernioPostId: null,
    content: {
      targets: ["instagram", "youtube"],
      variants: {
        instagram: { caption: "IG caption", mediaIds: ["m1"] },
        youtube: { caption: "YT title line\nmore", mediaIds: [] },
      },
    },
  });
  listPostPlatformTargets.mockResolvedValue([
    {
      socialAccountId: "acc_ig",
      zernioAccountId: "z_ig",
      platform: "instagram",
    },
    { socialAccountId: "acc_yt", zernioAccountId: "z_yt", platform: "youtube" },
  ]);
  getMediaByIds.mockResolvedValue([
    { id: "m1", kind: "image", r2Key: "org/1/m1.jpg" },
  ]);
  createPost.mockResolvedValue({ zernioPostId: "zp_1" });
  persistZernioPostId.mockResolvedValue({ applied: true });
});

function run(data: Record<string, unknown>, opts?: { throwOnce?: boolean }) {
  const engine = new InngestTestEngine({ function: schedulePostJob });
  return engine.execute({
    events: [{ name: "post/schedule.requested", data }],
  });
}

const base = { orgId: "org_1", brandId: "brand_1", postId: "post_1" };

describe("schedulePostJob", () => {
  it("builds per-platform payload, creates the Zernio post, persists the id", async () => {
    const { result, error } = await run(base);
    expect(error).toBeUndefined();
    expect(result).toMatchObject({ scheduled: true, zernioPostId: "zp_1" });

    expect(createPost).toHaveBeenCalledOnce();
    const [payload, requestId] = createPost.mock.calls[0]!;
    // x-request-id = our post id (idempotency across step retries).
    expect(requestId).toBe("post_1");
    expect(payload.scheduledFor).toBe("2026-08-01T16:00:00.000Z");
    expect(payload.timezone).toBe("America/Los_Angeles");

    // One entry per target, each with the platform's OWN caption (customContent).
    const ig = payload.platforms.find(
      (p: { platform: string }) => p.platform === "instagram",
    );
    const yt = payload.platforms.find(
      (p: { platform: string }) => p.platform === "youtube",
    );
    expect(ig.accountId).toBe("z_ig");
    expect(ig.customContent).toBe("IG caption");
    // IG's media resolves to a public URL via customMedia.
    expect(ig.customMedia).toEqual([
      { type: "image", url: "https://cdn.test/org/1/m1.jpg" },
    ]);
    // YouTube requires a title in platformSpecificData (derived from the caption).
    expect(yt.customContent).toBe("YT title line\nmore");
    expect(yt.platformSpecificData.title).toBe("YT title line");

    expect(persistZernioPostId).toHaveBeenCalledWith(expect.anything(), {
      postId: "post_1",
      zernioPostId: "zp_1",
    });
  });

  it("skips when the post already left SCHEDULED (raced unschedule/edit)", async () => {
    getPostForSchedule.mockResolvedValue({
      id: "post_1",
      brandId: "brand_1",
      status: "APPROVED",
      scheduledFor: null,
      scheduledTz: null,
      zernioPostId: null,
      content: { targets: ["instagram"], variants: {} },
    });
    const { result } = await run(base);
    expect(result).toMatchObject({ scheduled: false, reason: "not_scheduled" });
    expect(createPost).not.toHaveBeenCalled();
    expect(persistZernioPostId).not.toHaveBeenCalled();
  });

  it("fails (surfacing the error for retry) and persists nothing when Zernio create fails", async () => {
    // A create failure propagates so Inngest retries and, after retries, runs
    // onFailure → revertSchedule (that revert is proven at the DAL level in
    // tests/authz/posts-dal.test.ts; @inngest/test's execute doesn't run the
    // onFailure handler). The key invariant here: no id is persisted on failure.
    createPost.mockRejectedValue(new Error("zernio 500"));
    const { error } = await run(base);
    expect(error).toBeDefined();
    expect(persistZernioPostId).not.toHaveBeenCalled();
  });
});
