import { InngestTestEngine } from "@inngest/test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { unschedulePostJob } from "@/server/jobs/publishing/unschedule.requested";

/**
 * Job-level tests for the F1 unschedule side-effect via `@inngest/test`. Proves
 * the deliberate delete-first / transition-after ordering (a failed Zernio
 * delete must NOT leave the post APPROVED while still live in Zernio) and that a
 * raced already-reverted post is handled without error.
 */
const { getSystemCtx, revertSchedule, deletePost } = vi.hoisted(() => ({
  getSystemCtx: vi.fn((orgId: string, jobName: string) => ({
    orgId,
    role: "system",
    brandIds: "all",
    jobName,
  })),
  revertSchedule: vi.fn(),
  deletePost: vi.fn(),
}));

vi.mock("@/server/auth/context", () => ({ getSystemCtx }));
vi.mock("@/server/dal/posts", () => ({ revertSchedule }));
vi.mock("@/server/services/zernio", () => ({ deletePost }));
vi.mock("@/server/services/observability", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

beforeEach(() => {
  vi.clearAllMocks();
  deletePost.mockResolvedValue(undefined);
  revertSchedule.mockResolvedValue({ id: "post_1", status: "APPROVED" });
});

function run() {
  const engine = new InngestTestEngine({ function: unschedulePostJob });
  return engine.execute({
    events: [
      {
        name: "post/unschedule.requested",
        data: {
          orgId: "org_1",
          brandId: "brand_1",
          postId: "post_1",
          zernioPostId: "zp_1",
        },
      },
    ],
  });
}

describe("unschedulePostJob", () => {
  it("deletes the Zernio post first, then reverts to APPROVED", async () => {
    const order: string[] = [];
    deletePost.mockImplementation(async () => {
      order.push("delete");
    });
    revertSchedule.mockImplementation(async () => {
      order.push("revert");
      return { id: "post_1", status: "APPROVED" };
    });

    const { result, error } = await run();
    expect(error).toBeUndefined();
    expect(result).toMatchObject({ unscheduled: true, reverted: true });
    expect(deletePost).toHaveBeenCalledWith("zp_1");
    expect(revertSchedule).toHaveBeenCalledWith(expect.anything(), {
      postId: "post_1",
      auditAction: "post.unschedule",
      // Generation guard: only revert if the post still points at the id we deleted.
      expectedZernioPostId: "zp_1",
    });
    // Ordering is the safety property: delete must confirm before the DB flips.
    expect(order).toEqual(["delete", "revert"]);
  });

  it("returns reverted:false (no error) when the post was already reverted", async () => {
    revertSchedule.mockRejectedValue(new Error("not found"));
    const { result, error } = await run();
    expect(error).toBeUndefined();
    expect(result).toMatchObject({ unscheduled: true, reverted: false });
  });
});
