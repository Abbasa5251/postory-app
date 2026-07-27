import { InngestTestEngine } from "@inngest/test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TransitionError } from "@/server/domain/errors";
import { zernioWebhookJob } from "@/server/jobs/webhooks/zernio.received";

/**
 * Job-level tests for the F3 Zernio webhook processor via `@inngest/test`.
 * Proves the §5 webhook-owned dispatch: published/failed apply the terminal
 * edge through the org-scoped DAL (resolved org → system ctx), notifications
 * fan out only when the transition APPLIED, replays and out-of-order
 * deliveries are recorded no-ops, post.partial defers (founder call), and
 * account.disconnected alerts without touching social_accounts. DAL + env
 * mocked at their module boundary — no network, no DB.
 */

const {
  getSystemCtx,
  getWebhookEventByProviderId,
  markWebhookEventProcessed,
  markWebhookEventError,
  resolvePostByZernioPostId,
  resolveAccountByZernioAccountId,
  applyPublishOutcome,
  listPostPlatformTargets,
  logWarn,
} = vi.hoisted(() => ({
  getSystemCtx: vi.fn((orgId: string, jobName: string) => ({
    orgId,
    role: "system",
    brandIds: "all",
    jobName,
  })),
  getWebhookEventByProviderId: vi.fn(),
  markWebhookEventProcessed: vi.fn(),
  markWebhookEventError: vi.fn(),
  resolvePostByZernioPostId: vi.fn(),
  resolveAccountByZernioAccountId: vi.fn(),
  applyPublishOutcome: vi.fn(),
  listPostPlatformTargets: vi.fn(),
  logWarn: vi.fn(),
}));

vi.mock("@/server/auth/context", () => ({ getSystemCtx }));
vi.mock("@/server/dal/webhook-events", () => ({
  getWebhookEventByProviderId,
  markWebhookEventProcessed,
  markWebhookEventError,
  resolvePostByZernioPostId,
  resolveAccountByZernioAccountId,
}));
vi.mock("@/server/dal/posts", () => ({
  applyPublishOutcome,
  listPostPlatformTargets,
}));
vi.mock("@/server/services/observability", () => ({
  log: { info: vi.fn(), warn: logWarn, error: vi.fn(), debug: vi.fn() },
  captureError: vi.fn(),
}));
vi.mock("@/lib/env/server", () => ({
  env: { BETTER_AUTH_URL: "https://app.test" },
}));

const PUBLISHED_PAYLOAD = {
  id: "evt_pub_1",
  event: "post.published",
  timestamp: "2026-07-27T10:00:05Z",
  post: {
    id: "zp_1",
    content: "Hello!",
    status: "published",
    scheduledFor: "2026-07-27T10:00:00Z",
    publishedAt: "2026-07-27T10:00:05Z",
    platforms: [
      {
        platform: "instagram",
        status: "published",
        accountId: "z_ig",
        platformPostId: "ig_123",
        publishedUrl: "https://instagram.com/p/abc",
      },
    ],
  },
};

function eventRow(payload: unknown, overrides: Record<string, unknown> = {}) {
  return {
    id: "we_1",
    provider: "zernio",
    providerEventId: (payload as { id?: string }).id ?? "evt_x",
    payload,
    processedAt: null,
    error: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resolvePostByZernioPostId.mockResolvedValue({
    orgId: "org_1",
    postId: "post_1",
    brandId: "brand_1",
    status: "SCHEDULED",
  });
  listPostPlatformTargets.mockResolvedValue([
    {
      socialAccountId: "acc_ig",
      zernioAccountId: "z_ig",
      platform: "instagram",
    },
  ]);
  applyPublishOutcome.mockResolvedValue({ applied: true, status: "PUBLISHED" });
});

// step.sendEvent hits the real Inngest client — stub both send steps by id.
// The steps array MUST be built fresh per run: @inngest/test's
// InngestTestRun.updateState PUSHES each completed step's memoized result into
// the array it was given, so a shared module-level array would replay the
// first test's step results into every later engine (verified against
// @inngest/test 0.x source — InngestTestRun.js updateState).
function run(data: Record<string, unknown>) {
  const engine = new InngestTestEngine({
    function: zernioWebhookJob,
    steps: [
      { id: "send-post-notification", handler: () => ({ ids: ["stub"] }) },
      { id: "send-account-notification", handler: () => ({ ids: ["stub"] }) },
    ],
  });
  return engine.execute({
    events: [{ name: "webhook/zernio.received", data }],
  });
}

const base = {
  providerEventId: "evt_pub_1",
  event: "post.published",
  // Mirrors the route's contract: post events are keyed `post:<zernioPostId>`.
  concurrencyKey: "post:zp_1",
};

describe("zernioWebhookJob — post.published", () => {
  it("resolves the org, applies publish_succeed with matched platform outcomes, marks processed", async () => {
    getWebhookEventByProviderId.mockResolvedValue(eventRow(PUBLISHED_PAYLOAD));

    const { result, error } = await run(base);
    expect(error).toBeUndefined();
    expect(result).toMatchObject({ processed: true, kind: "post" });

    // Org resolved from the Zernio post id → system ctx for the scoped write.
    expect(resolvePostByZernioPostId).toHaveBeenCalledWith("zp_1");
    expect(getSystemCtx).toHaveBeenCalledWith(
      "org_1",
      "webhook/zernio.received",
    );

    const [, input] = applyPublishOutcome.mock.calls[0]!;
    expect(input.postId).toBe("post_1");
    expect(input.action).toBe("publish_succeed");
    // Matched by Zernio account id → our social_account id.
    expect(input.platformOutcomes).toEqual([
      {
        socialAccountId: "acc_ig",
        status: "published",
        publishedUrl: "https://instagram.com/p/abc",
        error: null,
        publishedAt: new Date("2026-07-27T10:00:05Z"),
      },
    ]);
    // publish_result mirrors the delivery for the F5/G2 readers.
    expect(input.publishResult).toEqual({
      event: "post.published",
      receivedAt: "2026-07-27T10:00:05Z",
      platforms: [
        {
          platform: "instagram",
          status: "published",
          publishedUrl: "https://instagram.com/p/abc",
          platformPostId: "ig_123",
        },
      ],
    });

    // Marked processed with the org back-filled — AFTER the apply.
    expect(markWebhookEventProcessed).toHaveBeenCalledWith("we_1", {
      orgId: "org_1",
    });
  });

  it("matches platform entries by slug when the delivery has no accountId", async () => {
    const payload = {
      ...PUBLISHED_PAYLOAD,
      post: {
        ...PUBLISHED_PAYLOAD.post,
        platforms: [{ platform: "instagram", status: "published" }],
      },
    };
    getWebhookEventByProviderId.mockResolvedValue(eventRow(payload));
    const { error } = await run(base);
    expect(error).toBeUndefined();
    const [, input] = applyPublishOutcome.mock.calls[0]!;
    expect(input.platformOutcomes[0].socialAccountId).toBe("acc_ig");
  });

  it("skips (no email) when the transition raced: applied=false", async () => {
    getWebhookEventByProviderId.mockResolvedValue(eventRow(PUBLISHED_PAYLOAD));
    applyPublishOutcome.mockResolvedValue({
      applied: false,
      status: "PUBLISHED",
    });
    const { result, error } = await run(base);
    expect(error).toBeUndefined();
    // Still processed (kind post), but the notify send must not have run —
    // we can't observe the stubbed step directly, so assert via the result
    // and the raced warning.
    expect(result).toMatchObject({ processed: true, kind: "post" });
    expect(logWarn).toHaveBeenCalledWith(
      "zernio publish outcome raced — recorded no-op",
      expect.objectContaining({ postId: "post_1" }),
    );
  });
});

describe("zernioWebhookJob — post.failed", () => {
  it("applies publish_fail with the per-platform errors", async () => {
    const payload = {
      id: "evt_fail_1",
      event: "post.failed",
      timestamp: "2026-07-27T10:00:05Z",
      post: {
        id: "zp_1",
        content: "Hello!",
        status: "failed",
        scheduledFor: "2026-07-27T10:00:00Z",
        platforms: [
          {
            platform: "instagram",
            status: "failed",
            accountId: "z_ig",
            error: "Rate limit exceeded",
          },
        ],
      },
    };
    getWebhookEventByProviderId.mockResolvedValue(eventRow(payload));
    applyPublishOutcome.mockResolvedValue({ applied: true, status: "FAILED" });

    const { error } = await run({
      ...base,
      providerEventId: "evt_fail_1",
      event: "post.failed",
    });
    expect(error).toBeUndefined();
    const [, input] = applyPublishOutcome.mock.calls[0]!;
    expect(input.action).toBe("publish_fail");
    expect(input.platformOutcomes[0]).toMatchObject({
      socialAccountId: "acc_ig",
      status: "failed",
      error: "Rate limit exceeded",
      publishedAt: null,
    });
  });
});

describe("zernioWebhookJob — idempotency & ordering", () => {
  it("skips an already-processed delivery (redelivery beyond the 24h dedupe)", async () => {
    getWebhookEventByProviderId.mockResolvedValue(
      eventRow(PUBLISHED_PAYLOAD, { processedAt: new Date() }),
    );
    const { result, error } = await run(base);
    expect(error).toBeUndefined();
    expect(result).toEqual({ processed: false, reason: "already_processed" });
    expect(applyPublishOutcome).not.toHaveBeenCalled();
    expect(markWebhookEventProcessed).not.toHaveBeenCalled();
  });

  it("records an out-of-order delivery as a no-op (TransitionError → stale_transition)", async () => {
    getWebhookEventByProviderId.mockResolvedValue(eventRow(PUBLISHED_PAYLOAD));
    resolvePostByZernioPostId.mockResolvedValue({
      orgId: "org_1",
      postId: "post_1",
      brandId: "brand_1",
      status: "FAILED",
    });
    applyPublishOutcome.mockRejectedValue(
      new TransitionError("A FAILED post can't be publish succeed."),
    );
    const { result, error } = await run(base);
    expect(error).toBeUndefined();
    expect(result).toEqual({ processed: false, reason: "stale_transition" });
    expect(markWebhookEventProcessed).toHaveBeenCalledWith("we_1", {
      orgId: "org_1",
      note: "stale_transition",
    });
  });

  it("marks an unresolvable Zernio post id as drift (post_not_found), no write", async () => {
    getWebhookEventByProviderId.mockResolvedValue(eventRow(PUBLISHED_PAYLOAD));
    resolvePostByZernioPostId.mockResolvedValue(null);
    const { result, error } = await run(base);
    expect(error).toBeUndefined();
    expect(result).toEqual({ processed: false, reason: "post_not_found" });
    expect(applyPublishOutcome).not.toHaveBeenCalled();
    expect(markWebhookEventProcessed).toHaveBeenCalledWith("we_1", {
      note: "post_not_found",
    });
  });

  it("skips a missing row (torn ingest) with a warning", async () => {
    getWebhookEventByProviderId.mockResolvedValue(null);
    const { result, error } = await run(base);
    expect(error).toBeUndefined();
    expect(result).toEqual({ processed: false, reason: "row_missing" });
  });

  it("a signed-but-schema-violating payload records invalid_payload instead of hard-failing (poison guard)", async () => {
    // A post event whose post object lacks the required id — spec drift.
    const payload = {
      id: "evt_bad_1",
      event: "post.published",
      timestamp: "2026-07-27T10:00:05Z",
      post: { status: "published" },
    };
    getWebhookEventByProviderId.mockResolvedValue(eventRow(payload));
    const { result, error } = await run({
      ...base,
      providerEventId: "evt_bad_1",
    });
    expect(error).toBeUndefined();
    expect(result).toEqual({ processed: false, reason: "invalid_payload" });
    expect(applyPublishOutcome).not.toHaveBeenCalled();
    // Recorded as an error with processed_at left NULL (F4 tail), not a crash.
    expect(markWebhookEventError).toHaveBeenCalledWith(
      "we_1",
      expect.stringContaining("invalid_payload:"),
    );
    expect(markWebhookEventProcessed).not.toHaveBeenCalled();
  });

  it("slug fallback is skipped when two targets share the platform (ambiguous, ADR-009)", async () => {
    listPostPlatformTargets.mockResolvedValue([
      {
        socialAccountId: "acc_ig_a",
        zernioAccountId: "z_ig_a",
        platform: "instagram",
      },
      {
        socialAccountId: "acc_ig_b",
        zernioAccountId: "z_ig_b",
        platform: "instagram",
      },
    ]);
    const payload = {
      ...PUBLISHED_PAYLOAD,
      post: {
        ...PUBLISHED_PAYLOAD.post,
        // No accountId → only the (ambiguous) slug is available.
        platforms: [{ platform: "instagram", status: "published" }],
      },
    };
    getWebhookEventByProviderId.mockResolvedValue(eventRow(payload));
    const { result, error } = await run(base);
    expect(error).toBeUndefined();
    // The post-level flip still applies and processes, but NO arbitrary
    // platform row is stamped.
    expect(result).toMatchObject({ processed: true, kind: "post" });
    const [, input] = applyPublishOutcome.mock.calls[0]!;
    expect(input.action).toBe("publish_succeed");
    expect(input.platformOutcomes).toEqual([]);
    expect(markWebhookEventProcessed).toHaveBeenCalledWith("we_1", {
      orgId: "org_1",
    });
    expect(logWarn).toHaveBeenCalledWith(
      "zernio webhook platform entry matched no target",
      expect.objectContaining({ ambiguous: true }),
    );
  });
});

describe("zernioWebhookJob — deferred / ignored events", () => {
  it("post.partial: stored + acked, NO post mutation (F5 founder call)", async () => {
    const payload = {
      ...PUBLISHED_PAYLOAD,
      id: "evt_part_1",
      event: "post.partial",
    };
    getWebhookEventByProviderId.mockResolvedValue(eventRow(payload));
    const { result, error } = await run({
      ...base,
      providerEventId: "evt_part_1",
      event: "post.partial",
    });
    expect(error).toBeUndefined();
    expect(result).toEqual({
      processed: false,
      reason: "partial_deferred_f5",
    });
    expect(applyPublishOutcome).not.toHaveBeenCalled();
    // Org still back-filled for the record.
    expect(markWebhookEventProcessed).toHaveBeenCalledWith("we_1", {
      orgId: "org_1",
      note: "partial_deferred_f5",
    });
  });

  it("unknown-but-signed events (webhook.test) are acked and recorded", async () => {
    const payload = {
      id: "evt_test_1",
      event: "webhook.test",
      timestamp: "2026-07-27T10:00:00Z",
      message: "hi",
    };
    getWebhookEventByProviderId.mockResolvedValue(eventRow(payload));
    const { result, error } = await run({
      ...base,
      providerEventId: "evt_test_1",
      event: "webhook.test",
      concurrencyKey: "evt_test_1",
    });
    expect(error).toBeUndefined();
    expect(result).toEqual({
      processed: false,
      reason: "ignored:webhook.test",
    });
    expect(markWebhookEventProcessed).toHaveBeenCalledWith("we_1", {
      note: "ignored:webhook.test",
    });
  });
});

describe("zernioWebhookJob — account.disconnected", () => {
  it("resolves the account and completes WITHOUT touching social_accounts", async () => {
    const payload = {
      id: "evt_acc_1",
      event: "account.disconnected",
      timestamp: "2026-07-27T10:00:00Z",
      account: {
        accountId: "z_ig",
        profileId: "prof_1",
        platform: "instagram",
        username: "acme",
        displayName: "Acme",
        disconnectionType: "unintentional",
        reason: "Token expired",
      },
    };
    getWebhookEventByProviderId.mockResolvedValue(eventRow(payload));
    resolveAccountByZernioAccountId.mockResolvedValue({
      orgId: "org_1",
      brandId: "brand_1",
      socialAccountId: "acc_ig",
      platform: "instagram",
      handle: "acme",
    });
    const { result, error } = await run({
      providerEventId: "evt_acc_1",
      event: "account.disconnected",
      concurrencyKey: "evt_acc_1",
    });
    expect(error).toBeUndefined();
    expect(result).toMatchObject({ processed: true, kind: "account" });
    expect(resolveAccountByZernioAccountId).toHaveBeenCalledWith("z_ig");
    // Alert-only: no post/account DAL writes from this path.
    expect(applyPublishOutcome).not.toHaveBeenCalled();
    expect(markWebhookEventProcessed).toHaveBeenCalledWith("we_1", {
      orgId: "org_1",
    });
  });

  it("acks an unresolvable account (account_not_found)", async () => {
    const payload = {
      id: "evt_acc_2",
      event: "account.disconnected",
      timestamp: "2026-07-27T10:00:00Z",
      account: { accountId: "z_gone", platform: "instagram" },
    };
    getWebhookEventByProviderId.mockResolvedValue(eventRow(payload));
    resolveAccountByZernioAccountId.mockResolvedValue(null);
    const { result, error } = await run({
      providerEventId: "evt_acc_2",
      event: "account.disconnected",
      concurrencyKey: "evt_acc_2",
    });
    expect(error).toBeUndefined();
    expect(result).toEqual({ processed: false, reason: "account_not_found" });
  });
});
