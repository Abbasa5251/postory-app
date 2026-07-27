import { describe, expect, it } from "vitest";
import {
  accountsResponseSchema,
  healthToStatus,
  normalizeAccount,
  normalizePostCreate,
  postCreateResponseSchema,
  profileCreateResponseSchema,
  zernioAccountDisconnectedWebhookSchema,
  zernioAccountSchema,
  zernioPostWebhookSchema,
  zernioWebhookEnvelopeSchema,
} from "@/server/services/zernio/schemas";

/**
 * Seam B (pure/validation): Zernio response parsing + normalization. External
 * responses are parsed at the boundary (AGENTS.md §9); these prove our handling
 * of the documented shape and our defensive picking of the undocumented fields.
 */
describe("Zernio response schemas", () => {
  it("parses a profile-create response and requires _id", () => {
    expect(
      profileCreateResponseSchema.parse({
        profile: { _id: "abc", name: "Acme" },
      }).profile._id,
    ).toBe("abc");
    expect(
      profileCreateResponseSchema.safeParse({ profile: { name: "no id" } })
        .success,
    ).toBe(false);
  });

  it("rejects an account missing the documented required fields", () => {
    expect(zernioAccountSchema.safeParse({ _id: "a1" }).success).toBe(false); // no platform
    expect(
      zernioAccountSchema.safeParse({ platform: "instagram" }).success,
    ).toBe(false); // no _id
  });

  it("accepts and passes through unexpected account fields", () => {
    const parsed = accountsResponseSchema.parse({
      accounts: [{ _id: "a1", platform: "instagram", somethingNew: 1 }],
    });
    expect(parsed.accounts[0]._id).toBe("a1");
  });
});

describe("postCreateResponseSchema / normalizePostCreate (F1)", () => {
  it("reads the id from `post` on a fresh create", () => {
    const parsed = postCreateResponseSchema.parse({
      message: "ok",
      post: { _id: "zp_1", status: "scheduled", extra: true },
    });
    expect(normalizePostCreate(parsed)).toEqual({ zernioPostId: "zp_1" });
  });

  it("reads the id from `existingPost` on an x-request-id retry (idempotency)", () => {
    // Within the ~5-min window Zernio returns 200 with the original under
    // `existingPost` (NOT `post`) — the retry must still yield the same id.
    const parsed = postCreateResponseSchema.parse({
      existingPost: { _id: "zp_1", platforms: [{ platform: "instagram" }] },
    });
    expect(normalizePostCreate(parsed)).toEqual({ zernioPostId: "zp_1" });
  });

  it("throws when neither key carries a post", () => {
    const parsed = postCreateResponseSchema.parse({ message: "weird" });
    expect(() => normalizePostCreate(parsed)).toThrow();
  });

  it("requires the post _id", () => {
    expect(
      postCreateResponseSchema.safeParse({ post: { status: "scheduled" } })
        .success,
    ).toBe(false);
  });
});

describe("normalizeAccount", () => {
  it("maps _id/platform/username and the profilePicture avatar", () => {
    expect(
      normalizeAccount({
        _id: "a1",
        platform: "instagram",
        username: "@acme",
        profilePicture: "https://img/acme.png",
      }),
    ).toEqual({
      zernioAccountId: "a1",
      platform: "instagram",
      handle: "@acme",
      avatarUrl: "https://img/acme.png",
    });
  });

  it("resolves the handle username → displayName → _id", () => {
    // username wins over displayName and _id.
    expect(
      normalizeAccount({
        _id: "a1",
        platform: "x",
        username: "U",
        displayName: "D",
      }).handle,
    ).toBe("U");
    // displayName wins over _id.
    expect(
      normalizeAccount({ _id: "a1", platform: "x", displayName: "D" }).handle,
    ).toBe("D");
    expect(normalizeAccount({ _id: "a1", platform: "x" }).handle).toBe("a1");
  });

  it("reads the avatar from profilePicture (the confirmed field), null when absent", () => {
    // Regression: the pre-fix code looked for picture/avatar/avatarUrl and
    // never `profilePicture`, so every avatar came back null (blank initials).
    expect(
      normalizeAccount({
        _id: "a1",
        platform: "x",
        profilePicture: "https://img/p.png",
      }).avatarUrl,
    ).toBe("https://img/p.png");
    expect(normalizeAccount({ _id: "a1", platform: "x" }).avatarUrl).toBe(null);
    // The spec allows an explicit null profilePicture.
    expect(
      normalizeAccount({ _id: "a1", platform: "x", profilePicture: null })
        .avatarUrl,
    ).toBe(null);
  });
});

describe("healthToStatus", () => {
  it("trusts needsReconnect=true as the definitive needs_reauth signal", () => {
    // Even with an otherwise-positive signal, needsReconnect wins.
    expect(
      healthToStatus({ accountId: "a1", needsReconnect: true, canPost: true }),
    ).toBe("needs_reauth");
  });

  it("maps a not-postable account to needs_reauth", () => {
    expect(healthToStatus({ accountId: "a1", canPost: false })).toBe(
      "needs_reauth",
    );
  });

  it("maps an error/warning status string to needs_reauth", () => {
    expect(healthToStatus({ accountId: "a1", status: "error" })).toBe(
      "needs_reauth",
    );
    expect(healthToStatus({ accountId: "a1", status: "WARNING" })).toBe(
      "needs_reauth",
    );
  });

  it("classifies a positive signal as connected", () => {
    expect(healthToStatus({ accountId: "a1", canPost: true })).toBe(
      "connected",
    );
    expect(healthToStatus({ accountId: "a1", status: "healthy" })).toBe(
      "connected",
    );
  });

  it("treats unknown/absent signals as needs_reauth (conservative)", () => {
    expect(healthToStatus({ accountId: "a1" })).toBe("needs_reauth");
    expect(healthToStatus({ accountId: "a1", status: "mystery" })).toBe(
      "needs_reauth",
    );
  });
});

describe("webhook payload schemas (F3, spec v1.0.4 webhooks object)", () => {
  it("envelope: accepts any signed event shape, requires only `event`", () => {
    expect(
      zernioWebhookEnvelopeSchema.parse({
        id: "evt_1",
        event: "webhook.test",
        message: "hi",
      }).event,
    ).toBe("webhook.test");
    // Undocumented shape with no id still ingests (body-hash fallback).
    expect(
      zernioWebhookEnvelopeSchema.safeParse({ event: "mystery.event" }).success,
    ).toBe(true);
    expect(zernioWebhookEnvelopeSchema.safeParse({ id: "evt_1" }).success).toBe(
      false,
    );
  });

  it("post webhook: parses the documented published delivery", () => {
    const parsed = zernioPostWebhookSchema.parse({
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
            accountId: "acc_1",
            platformPostId: "ig_123",
            publishedUrl: "https://instagram.com/p/abc",
          },
        ],
      },
    });
    expect(parsed.post.id).toBe("zp_1");
    expect(parsed.post.platforms[0].accountId).toBe("acc_1");
  });

  it("post webhook: rejects non-post events and missing post.id", () => {
    expect(
      zernioPostWebhookSchema.safeParse({
        id: "e",
        event: "account.disconnected",
        timestamp: "t",
        post: { id: "zp" },
      }).success,
    ).toBe(false);
    expect(
      zernioPostWebhookSchema.safeParse({
        id: "e",
        event: "post.failed",
        timestamp: "t",
        post: { status: "failed" },
      }).success,
    ).toBe(false);
  });

  it("post webhook: platforms defaults to [] and entries keep unexpected fields", () => {
    const noPlatforms = zernioPostWebhookSchema.parse({
      id: "e",
      event: "post.failed",
      timestamp: "t",
      post: { id: "zp_1" },
    });
    expect(noPlatforms.post.platforms).toEqual([]);
  });

  it("account.disconnected: parses the documented delivery, lenient on the enum", () => {
    const parsed = zernioAccountDisconnectedWebhookSchema.parse({
      id: "evt_acc_1",
      event: "account.disconnected",
      timestamp: "2026-07-27T10:00:00Z",
      account: {
        accountId: "acc_456",
        profileId: "prof_123",
        platform: "instagram",
        username: "myhandle",
        displayName: "My Account",
        disconnectionType: "some-new-value",
        reason: "Token expired",
      },
    });
    expect(parsed.account.accountId).toBe("acc_456");
    expect(
      zernioAccountDisconnectedWebhookSchema.safeParse({
        id: "e",
        event: "account.disconnected",
        timestamp: "t",
        account: { platform: "instagram" },
      }).success,
    ).toBe(false);
  });
});
