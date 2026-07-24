import { InngestTestEngine } from "@inngest/test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clientReviewJob } from "@/server/jobs/notification/client-review";

/**
 * Job-level test for the E4 CLIENT_REVIEW-entry side-effect via `@inngest/test`.
 * Proves it issues/refreshes the post's portal token and emails the client the
 * magic link when a client contact exists — and cleanly skips (no token, no
 * email) when the brand has no client contact on file.
 */
const {
  getSystemCtx,
  getBrandById,
  getDraftById,
  getActiveOrgName,
  issuePortalToken,
  sendClientApprovalRequestEmail,
  logWarn,
} = vi.hoisted(() => ({
  getSystemCtx: vi.fn((orgId: string, jobName: string) => ({
    orgId,
    role: "system",
    brandIds: "all",
    jobName,
  })),
  getBrandById: vi.fn(),
  getDraftById: vi.fn(),
  getActiveOrgName: vi.fn(),
  issuePortalToken: vi.fn(),
  sendClientApprovalRequestEmail: vi.fn(),
  logWarn: vi.fn(),
}));

vi.mock("@/server/auth/context", () => ({ getSystemCtx }));
vi.mock("@/server/dal/brands", () => ({ getBrandById }));
vi.mock("@/server/dal/posts", () => ({ getDraftById }));
vi.mock("@/server/dal/org", () => ({ getActiveOrgName }));
vi.mock("@/server/dal/portal", () => ({ issuePortalToken }));
vi.mock("@/server/services/email/notification-emails", () => ({
  sendClientApprovalRequestEmail,
}));
vi.mock("@/server/services/observability", () => ({
  log: { info: vi.fn(), warn: logWarn, error: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/env/server", () => ({
  env: { BETTER_AUTH_URL: "https://app.test" },
}));

beforeEach(() => {
  vi.clearAllMocks();
  getDraftById.mockResolvedValue({
    status: "CLIENT_REVIEW",
    content: {
      targets: ["instagram"],
      variants: { instagram: { caption: "Hello" } },
    },
  });
  getActiveOrgName.mockResolvedValue("Studio");
  issuePortalToken.mockResolvedValue({
    raw: "RAWTOKEN123",
    tokenId: "tok_1",
    expiresAt: new Date("2026-08-01T00:00:00Z"),
  });
});

function run(data: Record<string, unknown>) {
  const engine = new InngestTestEngine({ function: clientReviewJob });
  return engine.execute({
    events: [{ name: "portal/client_review.entered", data }],
  });
}

const base = { orgId: "org_1", brandId: "brand_1", postId: "post_1" };

describe("clientReviewJob", () => {
  it("issues a token + emails the client the magic link", async () => {
    getBrandById.mockResolvedValue({
      name: "Acme",
      clientContactEmail: "client@acme.co",
    });

    const { result, error } = await run(base);

    expect(error).toBeUndefined();
    expect(result).toMatchObject({ issued: true, sent: true });
    expect(issuePortalToken).toHaveBeenCalledWith(expect.anything(), {
      brandId: "brand_1",
      postId: "post_1",
    });
    expect(sendClientApprovalRequestEmail).toHaveBeenCalledOnce();
    const arg = sendClientApprovalRequestEmail.mock.calls[0]![0];
    expect(arg.to).toBe("client@acme.co");
    expect(arg.orgName).toBe("Studio");
    // The magic link carries the RAW token (never persisted) and points at the portal.
    expect(arg.url).toBe("https://app.test/portal/approve/RAWTOKEN123");
  });

  it("skips when the post has left CLIENT_REVIEW (raced edit/decision)", async () => {
    getBrandById.mockResolvedValue({
      name: "Acme",
      clientContactEmail: "client@acme.co",
    });
    getDraftById.mockResolvedValue({
      status: "CHANGES_REQUESTED",
      content: { targets: ["instagram"], variants: {} },
    });

    const { result } = await run(base);

    expect(result).toMatchObject({
      issued: false,
      sent: false,
      reason: "not_in_review",
    });
    expect(issuePortalToken).not.toHaveBeenCalled();
    expect(sendClientApprovalRequestEmail).not.toHaveBeenCalled();
  });

  it("skips (no token, no email) when the brand has no client contact", async () => {
    getBrandById.mockResolvedValue({ name: "Acme", clientContactEmail: null });

    const { result } = await run(base);

    expect(result).toMatchObject({
      issued: false,
      sent: false,
      reason: "no_client_contact",
    });
    expect(issuePortalToken).not.toHaveBeenCalled();
    expect(sendClientApprovalRequestEmail).not.toHaveBeenCalled();
    expect(logWarn).toHaveBeenCalled();
  });
});
