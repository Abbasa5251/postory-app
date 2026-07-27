import { InngestTestEngine } from "@inngest/test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { postNotificationJob } from "@/server/jobs/notification/post-notification";

/**
 * Job-level test for the E3 post-notification fan-out via `@inngest/test`. Proves
 * recipient routing per kind (submitted → reviewers, approved → author, mention
 * → targets), that the actor is excluded from their own event, and that a failed
 * send is best-effort (logged, not fatal; only successes counted).
 */

const {
  getSystemCtx,
  getBrandById,
  getDraftById,
  getCommentById,
  listBrandMemberIds,
  listOrgReviewers,
  getPostAuthor,
  getPostApprover,
  listOrgAdminsAndOwners,
  getMembersByIds,
  getNotificationPrefsForMembers,
  sendPostSubmittedEmail,
  sendPostApprovedEmail,
  sendPostChangesRequestedEmail,
  sendPostPublishedEmail,
  sendPostFailedEmail,
  sendMentionEmail,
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
  getCommentById: vi.fn(),
  listBrandMemberIds: vi.fn(),
  listOrgReviewers: vi.fn(),
  getPostAuthor: vi.fn(),
  getPostApprover: vi.fn(),
  listOrgAdminsAndOwners: vi.fn(),
  getMembersByIds: vi.fn(),
  getNotificationPrefsForMembers: vi.fn(),
  sendPostSubmittedEmail: vi.fn(),
  sendPostApprovedEmail: vi.fn(),
  sendPostChangesRequestedEmail: vi.fn(),
  sendPostPublishedEmail: vi.fn(),
  sendPostFailedEmail: vi.fn(),
  sendMentionEmail: vi.fn(),
  logWarn: vi.fn(),
}));

vi.mock("@/server/auth/context", () => ({ getSystemCtx }));
vi.mock("@/server/dal/brands", () => ({ getBrandById }));
vi.mock("@/server/dal/posts", () => ({ getDraftById }));
vi.mock("@/server/dal/comments", () => ({ getCommentById }));
vi.mock("@/server/dal/brand-members", () => ({ listBrandMemberIds }));
vi.mock("@/server/dal/org", () => ({
  listOrgReviewers,
  getPostAuthor,
  getPostApprover,
  listOrgAdminsAndOwners,
  getMembersByIds,
}));
vi.mock("@/server/dal/notification-prefs", () => ({
  getNotificationPrefsForMembers,
}));
vi.mock("@/server/services/email/notification-emails", () => ({
  sendPostSubmittedEmail,
  sendPostApprovedEmail,
  sendPostChangesRequestedEmail,
  sendPostPublishedEmail,
  sendPostFailedEmail,
  sendMentionEmail,
}));
vi.mock("@/server/services/observability", () => ({
  log: { info: vi.fn(), warn: logWarn, error: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/env/server", () => ({
  env: { BETTER_AUTH_URL: "https://app.test" },
}));

beforeEach(() => {
  vi.clearAllMocks();
  getBrandById.mockResolvedValue({ name: "Acme" });
  getDraftById.mockResolvedValue({
    content: {
      targets: ["instagram"],
      variants: { instagram: { caption: "Hello" } },
    },
  });
  // Actor-name lookup (ids include the actor) vs. recipient lookup.
  getMembersByIds.mockImplementation((_ctx: unknown, ids: string[]) =>
    ids.includes("m_actor")
      ? Promise.resolve([
          { memberId: "m_actor", name: "Alice", email: "a@x.co" },
        ])
      : Promise.resolve(
          ids.map((id) => ({ memberId: id, name: id, email: `${id}@x.co` })),
        ),
  );
  // F3 publish kinds: default to no approver, no admins, all-default prefs
  // (absent row = every toggle ON) — cases override what they exercise.
  getPostApprover.mockResolvedValue(null);
  listOrgAdminsAndOwners.mockResolvedValue([]);
  getNotificationPrefsForMembers.mockImplementation(
    (_ctx: unknown, ids: string[]) =>
      Promise.resolve(
        new Map(
          ids.map((id) => [
            id,
            {
              notifyPostPublished: true,
              notifyPostFailed: true,
              notifyAccountDisconnected: true,
            },
          ]),
        ),
      ),
  );
});

function run(data: Record<string, unknown>) {
  const engine = new InngestTestEngine({ function: postNotificationJob });
  return engine.execute({
    events: [{ name: "post/notification.requested", data }],
  });
}

const base = { orgId: "org_1", postId: "post_1", brandId: "brand_1" };

describe("postNotificationJob", () => {
  it("submitted → emails every brand-assigned reviewer except the actor", async () => {
    listOrgReviewers.mockResolvedValue([
      { memberId: "m_actor", name: "Alice", email: "a@x.co" },
      { memberId: "m2", name: "Bob", email: "b@x.co" },
      { memberId: "m3", name: "Cara", email: "c@x.co" },
    ]);
    // All three are assigned to the brand.
    listBrandMemberIds.mockResolvedValue(["m_actor", "m2", "m3"]);

    const { result, error } = await run({
      ...base,
      kind: "submitted",
      actorMemberId: "m_actor",
    });

    expect(error).toBeUndefined();
    expect(result).toMatchObject({ kind: "submitted", sent: 2 });
    expect(sendPostSubmittedEmail).toHaveBeenCalledTimes(2);
    const tos = sendPostSubmittedEmail.mock.calls.map((c) => c[0].to);
    expect(tos).toEqual(["b@x.co", "c@x.co"]);
    // Reviewer link points at the approvals queue.
    expect(sendPostSubmittedEmail.mock.calls[0]![0].url).toContain(
      "/approvals",
    );
  });

  it("submitted → excludes a reviewer not assigned to the brand (E2 scoping)", async () => {
    listOrgReviewers.mockResolvedValue([
      { memberId: "m2", name: "Bob", email: "b@x.co" },
      { memberId: "m3", name: "Cara", email: "c@x.co" },
    ]);
    // Only m2 is assigned to this brand; m3 must not be emailed.
    listBrandMemberIds.mockResolvedValue(["m2"]);

    const { result } = await run({
      ...base,
      kind: "submitted",
      actorMemberId: "m_actor",
    });
    expect(result).toMatchObject({ sent: 1 });
    expect(sendPostSubmittedEmail.mock.calls.map((c) => c[0].to)).toEqual([
      "b@x.co",
    ]);
  });

  it("approved → emails the post author", async () => {
    getPostAuthor.mockResolvedValue({
      memberId: "m_author",
      name: "Dana",
      email: "d@x.co",
    });

    const { result, error } = await run({
      ...base,
      kind: "approved",
      actorMemberId: "m_actor",
      note: "nice",
    });

    expect(error).toBeUndefined();
    expect(result).toMatchObject({ kind: "approved", sent: 1 });
    expect(sendPostApprovedEmail).toHaveBeenCalledOnce();
    expect(sendPostApprovedEmail.mock.calls[0]![0]).toMatchObject({
      to: "d@x.co",
      note: "nice",
    });
  });

  it("approved by the author themselves → nobody emailed (actor excluded)", async () => {
    getPostAuthor.mockResolvedValue({
      memberId: "m_actor",
      name: "Alice",
      email: "a@x.co",
    });

    const { result } = await run({
      ...base,
      kind: "approved",
      actorMemberId: "m_actor",
    });
    expect(result).toMatchObject({ sent: 0 });
    expect(sendPostApprovedEmail).not.toHaveBeenCalled();
  });

  it("mention → emails each mentioned member", async () => {
    getCommentById.mockResolvedValue({
      body: "look @[Bob](m2)",
      authorMemberId: "m_actor",
    });

    const { result, error } = await run({
      ...base,
      kind: "mention",
      actorMemberId: "m_actor",
      commentId: "c1",
      mentionedMemberIds: ["m2", "m3"],
    });

    expect(error).toBeUndefined();
    expect(result).toMatchObject({ kind: "mention", sent: 2 });
    expect(sendMentionEmail).toHaveBeenCalledTimes(2);
    // The excerpt collapses the marker to @Bob.
    expect(sendMentionEmail.mock.calls[0]![0].commentExcerpt).toBe("look @Bob");
  });

  it("published → author + approver + owners/admins, deduped (approver == author counted once)", async () => {
    // Author IS the approver (self-approval org) and also appears in admins.
    getPostAuthor.mockResolvedValue({
      memberId: "m2",
      name: "Bob",
      email: "b@x.co",
    });
    getPostApprover.mockResolvedValue({
      memberId: "m2",
      name: "Bob",
      email: "b@x.co",
    });
    listOrgAdminsAndOwners.mockResolvedValue([
      { memberId: "m2", name: "Bob", email: "b@x.co" },
      { memberId: "m_owner", name: "Olive", email: "o@x.co" },
    ]);

    const { result, error } = await run({
      ...base,
      kind: "published",
      actorMemberId: null,
      platforms: [
        {
          platform: "instagram",
          status: "published",
          publishedUrl: "https://instagram.com/p/abc",
        },
      ],
    });

    expect(error).toBeUndefined();
    expect(result).toMatchObject({ kind: "published", sent: 2 });
    expect(sendPostPublishedEmail).toHaveBeenCalledTimes(2);
    const tos = sendPostPublishedEmail.mock.calls.map((c) => c[0].to);
    expect(tos.sort()).toEqual(["b@x.co", "o@x.co"]);
    // The per-platform summary + posts-list link ride along.
    const first = sendPostPublishedEmail.mock.calls[0]![0];
    expect(first.platforms).toEqual([
      {
        platform: "instagram",
        status: "published",
        publishedUrl: "https://instagram.com/p/abc",
      },
    ]);
    expect(first.url).toContain("/brands/brand_1/posts");
  });

  it("published → a recipient with notifyPostPublished OFF is skipped", async () => {
    getPostAuthor.mockResolvedValue({
      memberId: "m2",
      name: "Bob",
      email: "b@x.co",
    });
    listOrgAdminsAndOwners.mockResolvedValue([
      { memberId: "m_owner", name: "Olive", email: "o@x.co" },
    ]);
    getNotificationPrefsForMembers.mockResolvedValue(
      new Map([
        [
          "m2",
          {
            notifyPostPublished: false, // Bob opted out of publish confirmations
            notifyPostFailed: true,
            notifyAccountDisconnected: true,
          },
        ],
        [
          "m_owner",
          {
            notifyPostPublished: true,
            notifyPostFailed: true,
            notifyAccountDisconnected: true,
          },
        ],
      ]),
    );

    const { result } = await run({
      ...base,
      kind: "published",
      actorMemberId: null,
      platforms: [],
    });
    expect(result).toMatchObject({ sent: 1 });
    expect(sendPostPublishedEmail).toHaveBeenCalledTimes(1);
    expect(sendPostPublishedEmail.mock.calls[0]![0].to).toBe("o@x.co");
  });

  it("publish_failed → uses the failed template and the notifyPostFailed toggle", async () => {
    getPostAuthor.mockResolvedValue({
      memberId: "m2",
      name: "Bob",
      email: "b@x.co",
    });
    getNotificationPrefsForMembers.mockResolvedValue(
      new Map([
        [
          "m2",
          {
            notifyPostPublished: true,
            notifyPostFailed: false, // failure emails off → nobody notified
            notifyAccountDisconnected: true,
          },
        ],
      ]),
    );

    const { result, error } = await run({
      ...base,
      kind: "publish_failed",
      actorMemberId: null,
      platforms: [
        { platform: "instagram", status: "failed", error: "Rate limit" },
      ],
    });
    expect(error).toBeUndefined();
    expect(result).toMatchObject({ kind: "publish_failed", sent: 0 });
    expect(sendPostFailedEmail).not.toHaveBeenCalled();
    expect(sendPostPublishedEmail).not.toHaveBeenCalled();
  });

  it("publish_failed → defaults (no prefs rows) email everyone in the set", async () => {
    getPostAuthor.mockResolvedValue({
      memberId: "m2",
      name: "Bob",
      email: "b@x.co",
    });
    listOrgAdminsAndOwners.mockResolvedValue([
      { memberId: "m_owner", name: "Olive", email: "o@x.co" },
    ]);

    const { result, error } = await run({
      ...base,
      kind: "publish_failed",
      actorMemberId: null,
      platforms: [
        { platform: "instagram", status: "failed", error: "Rate limit" },
      ],
    });
    expect(error).toBeUndefined();
    expect(result).toMatchObject({ sent: 2 });
    expect(sendPostFailedEmail).toHaveBeenCalledTimes(2);
    expect(sendPostFailedEmail.mock.calls[0]![0].platforms[0].error).toBe(
      "Rate limit",
    );
  });

  it("is best-effort: one failed send is logged, others still count", async () => {
    listOrgReviewers.mockResolvedValue([
      { memberId: "m2", name: "Bob", email: "b@x.co" },
      { memberId: "m3", name: "Cara", email: "c@x.co" },
    ]);
    listBrandMemberIds.mockResolvedValue(["m2", "m3"]);
    sendPostSubmittedEmail.mockRejectedValueOnce(new Error("bounce"));

    const { result, error } = await run({
      ...base,
      kind: "submitted",
      actorMemberId: "m_actor",
    });

    expect(error).toBeUndefined();
    expect(result).toMatchObject({ recipients: 2, sent: 1 });
    expect(logWarn).toHaveBeenCalled();
  });
});
