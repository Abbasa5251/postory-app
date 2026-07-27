import { InngestTestEngine } from "@inngest/test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { accountDisconnectedJob } from "@/server/jobs/notification/account-disconnected";

/**
 * Job-level test for the F3 account-disconnected alert fan-out. Audience =
 * org owners/admins, each filtered by their own notifyAccountDisconnected
 * toggle; alert-only (no DAL writes); best-effort sends.
 */

const {
  getSystemCtx,
  getBrandById,
  listOrgAdminsAndOwners,
  getNotificationPrefsForMembers,
  sendAccountDisconnectedEmail,
  logWarn,
} = vi.hoisted(() => ({
  getSystemCtx: vi.fn((orgId: string, jobName: string) => ({
    orgId,
    role: "system",
    brandIds: "all",
    jobName,
  })),
  getBrandById: vi.fn(),
  listOrgAdminsAndOwners: vi.fn(),
  getNotificationPrefsForMembers: vi.fn(),
  sendAccountDisconnectedEmail: vi.fn(),
  logWarn: vi.fn(),
}));

vi.mock("@/server/auth/context", () => ({ getSystemCtx }));
vi.mock("@/server/dal/brands", () => ({ getBrandById }));
vi.mock("@/server/dal/org", () => ({ listOrgAdminsAndOwners }));
vi.mock("@/server/dal/notification-prefs", () => ({
  getNotificationPrefsForMembers,
}));
vi.mock("@/server/services/email/notification-emails", () => ({
  sendAccountDisconnectedEmail,
}));
vi.mock("@/server/services/observability", () => ({
  log: { info: vi.fn(), warn: logWarn, error: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/env/server", () => ({
  env: { BETTER_AUTH_URL: "https://app.test" },
}));

const PREFS_ON = {
  notifyPostPublished: true,
  notifyPostFailed: true,
  notifyAccountDisconnected: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  getBrandById.mockResolvedValue({ name: "Acme" });
  listOrgAdminsAndOwners.mockResolvedValue([
    { memberId: "m_owner", name: "Olive", email: "o@x.co" },
    { memberId: "m_admin", name: "Ada", email: "a@x.co" },
  ]);
  getNotificationPrefsForMembers.mockImplementation(
    (_ctx: unknown, ids: string[]) =>
      Promise.resolve(new Map(ids.map((id) => [id, PREFS_ON]))),
  );
});

function run(data: Record<string, unknown>) {
  const engine = new InngestTestEngine({ function: accountDisconnectedJob });
  return engine.execute({
    events: [{ name: "account/disconnected.notification", data }],
  });
}

const base = {
  orgId: "org_1",
  brandId: "brand_1",
  socialAccountId: "acc_1",
  platform: "instagram",
  handle: "acme",
  reason: "Token expired",
};

describe("accountDisconnectedJob", () => {
  it("emails every owner/admin with the reconnect link", async () => {
    const { result, error } = await run(base);
    expect(error).toBeUndefined();
    expect(result).toEqual({ recipients: 2, sent: 2 });
    expect(sendAccountDisconnectedEmail).toHaveBeenCalledTimes(2);
    const first = sendAccountDisconnectedEmail.mock.calls[0]![0];
    expect(first).toMatchObject({
      to: "o@x.co",
      brandName: "Acme",
      platform: "instagram",
      handle: "acme",
      reason: "Token expired",
    });
    expect(first.url).toBe("https://app.test/brands/brand_1/accounts");
  });

  it("skips a recipient whose notifyAccountDisconnected toggle is OFF", async () => {
    getNotificationPrefsForMembers.mockResolvedValue(
      new Map([
        ["m_owner", { ...PREFS_ON, notifyAccountDisconnected: false }],
        ["m_admin", PREFS_ON],
      ]),
    );
    const { result } = await run(base);
    expect(result).toEqual({ recipients: 1, sent: 1 });
    expect(sendAccountDisconnectedEmail).toHaveBeenCalledTimes(1);
    expect(sendAccountDisconnectedEmail.mock.calls[0]![0].to).toBe("a@x.co");
  });

  it("is best-effort: one failed send is logged, the other still counts", async () => {
    sendAccountDisconnectedEmail.mockRejectedValueOnce(new Error("bounce"));
    const { result, error } = await run(base);
    expect(error).toBeUndefined();
    expect(result).toEqual({ recipients: 2, sent: 1 });
    expect(logWarn).toHaveBeenCalled();
  });
});
