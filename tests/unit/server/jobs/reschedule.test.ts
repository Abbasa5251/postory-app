import { InngestTestEngine } from "@inngest/test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { reschedulePostJob } from "@/server/jobs/publishing/reschedule.requested";
import { ZernioError } from "@/server/services/zernio/errors";

/**
 * Job-level tests for the F2 reschedule sync via `@inngest/test`. Proves the
 * convergence contract (the PUT carries the CURRENT DB scheduled_for, never the
 * event payload), the skip when the post left SCHEDULED, the retryable wait for
 * a not-yet-created Zernio post, and the 404/400 → NonRetriableError drift
 * classification. Zernio + DAL mocked at the module boundary — no network/DB.
 * (onFailure is log-only by design — the job imports no DAL mutation at all, so
 * a "revert" is structurally impossible; @inngest/test doesn't run onFailure.)
 */
const { getSystemCtx, getPostForSchedule, updatePost } = vi.hoisted(() => ({
  getSystemCtx: vi.fn((orgId: string, jobName: string) => ({
    orgId,
    role: "system",
    brandIds: "all",
    jobName,
  })),
  getPostForSchedule: vi.fn(),
  updatePost: vi.fn(),
}));

vi.mock("@/server/auth/context", () => ({ getSystemCtx }));
vi.mock("@/server/dal/posts", () => ({ getPostForSchedule }));
vi.mock("@/server/services/zernio", async () => {
  const { ZernioError: RealZernioError } = await import(
    "@/server/services/zernio/errors"
  );
  return { updatePost, ZernioError: RealZernioError };
});
vi.mock("@/server/services/observability", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  captureError: vi.fn(),
}));

const SCHEDULED_POST = {
  id: "post_1",
  brandId: "brand_1",
  status: "SCHEDULED",
  scheduledFor: new Date("2026-08-03T14:00:00.000Z"),
  scheduledTz: "America/Los_Angeles",
  zernioPostId: "zp_1",
  content: { targets: ["instagram"], variants: {} },
};

beforeEach(() => {
  vi.clearAllMocks();
  getPostForSchedule.mockResolvedValue(SCHEDULED_POST);
  updatePost.mockResolvedValue({ status: "scheduled" });
});

function run(data: Record<string, unknown>) {
  const engine = new InngestTestEngine({ function: reschedulePostJob });
  return engine.execute({
    events: [{ name: "post/reschedule.requested", data }],
  });
}

const base = {
  orgId: "org_1",
  brandId: "brand_1",
  postId: "post_1",
  // Deliberately STALE relative to the DB row above — the convergence proof.
  scheduledFor: "2026-08-02T10:00:00.000Z",
  previousScheduledFor: "2026-08-01T16:00:00.000Z",
  tz: "UTC",
};

describe("reschedulePostJob", () => {
  it("PUTs the CURRENT DB scheduled_for/tz, not the event payload (convergence)", async () => {
    const { result, error } = await run(base);
    expect(error).toBeUndefined();
    expect(result).toMatchObject({
      synced: true,
      scheduledFor: "2026-08-03T14:00:00.000Z",
    });
    expect(updatePost).toHaveBeenCalledOnce();
    expect(updatePost).toHaveBeenCalledWith("zp_1", {
      scheduledFor: "2026-08-03T14:00:00.000Z", // DB value
      timezone: "America/Los_Angeles", // DB snapshot tz, not event tz
    });
  });

  it("skips (no PUT) when the post already left SCHEDULED", async () => {
    getPostForSchedule.mockResolvedValue({
      ...SCHEDULED_POST,
      status: "APPROVED",
      scheduledFor: null,
    });
    const { result } = await run(base);
    expect(result).toMatchObject({ synced: false, reason: "not_scheduled" });
    expect(updatePost).not.toHaveBeenCalled();
  });

  it("throws retryably while the Zernio post id is missing, then succeeds once it lands", async () => {
    getPostForSchedule.mockResolvedValue({
      ...SCHEDULED_POST,
      zernioPostId: null,
    });
    const first = await run(base);
    // Plain Error — retryable (the create job's persist step will land the id).
    expect((first.error as Error).message).toContain(
      "Zernio post not yet created",
    );
    expect(updatePost).not.toHaveBeenCalled();

    // A later retry finds the id and syncs the current DB instant.
    getPostForSchedule.mockResolvedValue(SCHEDULED_POST);
    const second = await run(base);
    expect(second.error).toBeUndefined();
    expect(updatePost).toHaveBeenCalledWith("zp_1", {
      scheduledFor: "2026-08-03T14:00:00.000Z",
      timezone: "America/Los_Angeles",
    });
  });

  // The engine serializes errors across its execution boundary, so instanceof
  // NonRetriableError doesn't survive — assert on the wrapper message, which
  // exists ONLY on the non-retryable classification path.
  it("classifies Zernio 404/400 as non-retryable (drift for F4, not transience)", async () => {
    for (const status of [404, 400]) {
      updatePost.mockRejectedValueOnce(
        new ZernioError(`Zernio API returned ${status}`, {
          code: "HTTP_ERROR",
          status,
        }),
      );
      const { error } = await run(base);
      expect((error as Error).message).toContain(
        `Zernio reschedule rejected (${status})`,
      );
    }
  });

  it("lets network/5xx errors propagate unwrapped (retryable)", async () => {
    updatePost.mockRejectedValue(
      new ZernioError("Zernio API returned 500", {
        code: "HTTP_ERROR",
        status: 500,
      }),
    );
    const { error } = await run(base);
    expect(error).toBeDefined();
    expect((error as Error).message).toContain("Zernio API returned 500");
    expect((error as Error).message).not.toContain("reschedule rejected");
  });
});
