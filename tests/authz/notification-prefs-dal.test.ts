import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_NOTIFICATION_PREFS,
  getNotificationPrefs,
  getNotificationPrefsForMembers,
  upsertNotificationPrefs,
} from "@/server/dal/notification-prefs";
import { ForbiddenError } from "@/server/domain/errors";
import { memberCtx, systemCtx } from "../helpers/ctx";
import {
  captureInserts,
  makeBatch,
  makeSelectChain,
  renderedWhere,
} from "../helpers/db-mock";

/**
 * F3 notification-preferences DAL matrix (tests/authz/README.md): every query
 * org-scoped; the write path structurally pins member_id to ctx.memberId (the
 * `notifications:manage` permission every role holds can never reach another
 * seat); absent rows resolve to defaults; system ctxs have no own-prefs.
 */

const { select, insert, batch } = vi.hoisted(() => ({
  select: vi.fn(),
  insert: vi.fn(),
  batch: vi.fn(),
}));
vi.mock("@/db/db", () => ({ db: { select, insert, batch } }));

beforeEach(() => {
  select.mockReset();
  insert.mockReset();
  batch.mockReset();
});

function type(values: unknown) {
  return values as Record<string, unknown>;
}

const ALL_OFF = {
  notifyPostPublished: false,
  notifyPostFailed: false,
  notifyAccountDisconnected: false,
};

describe("getNotificationPrefs — own row, org+member scoped", () => {
  it("filters on org_id = ctx.orgId AND member_id = ctx.memberId", async () => {
    const chain = makeSelectChain(select, [ALL_OFF]);
    const prefs = await getNotificationPrefs(memberCtx());
    const query = renderedWhere(chain);
    expect(query.sql).toContain("org_id");
    expect(query.sql).toContain("member_id");
    expect(query.params).toEqual(["org_1", "member_1"]);
    expect(prefs).toEqual(ALL_OFF);
  });

  it("returns the defaults (all ON) when no row exists — lazy rows", async () => {
    makeSelectChain(select, []);
    expect(await getNotificationPrefs(memberCtx())).toEqual(
      DEFAULT_NOTIFICATION_PREFS,
    );
  });

  it("refuses a system ctx (no member to have prefs)", async () => {
    await expect(getNotificationPrefs(systemCtx())).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    expect(select).not.toHaveBeenCalled();
  });
});

describe("getNotificationPrefsForMembers — job fan-out read", () => {
  it("org-scopes the read and fills defaults for members without rows", async () => {
    const chain = makeSelectChain(select, [
      { memberId: "member_2", ...ALL_OFF },
    ]);
    const prefs = await getNotificationPrefsForMembers(systemCtx(), [
      "member_1",
      "member_2",
    ]);
    const query = renderedWhere(chain);
    expect(query.sql).toContain("org_id");
    expect(query.params).toContain("org_1");
    // member_1 has no row → defaults; member_2's stored row wins.
    expect(prefs.get("member_1")).toEqual(DEFAULT_NOTIFICATION_PREFS);
    expect(prefs.get("member_2")).toEqual(ALL_OFF);
  });

  it("a cross-org member id resolves to defaults, never another org's row", async () => {
    // The org-scoped where drops the foreign row; the id still gets defaults
    // (harmless: recipient sets come from org-scoped resolvers upstream).
    makeSelectChain(select, []);
    const prefs = await getNotificationPrefsForMembers(systemCtx(), [
      "member_other_org",
    ]);
    expect(prefs.get("member_other_org")).toEqual(DEFAULT_NOTIFICATION_PREFS);
  });

  it("empty input → no query", async () => {
    const prefs = await getNotificationPrefsForMembers(systemCtx(), []);
    expect(prefs.size).toBe(0);
    expect(select).not.toHaveBeenCalled();
  });
});

describe("upsertNotificationPrefs — own row only, audited", () => {
  it("writes org_id AND member_id from ctx (never input), upserts on the org+member unique, audits", async () => {
    makeSelectChain(select, []); // no existing row → merge over defaults
    const inserts = captureInserts(insert);
    makeBatch(batch);

    const result = await upsertNotificationPrefs(memberCtx(), {
      notifyPostFailed: false,
    });
    expect(result).toEqual({
      ...DEFAULT_NOTIFICATION_PREFS,
      notifyPostFailed: false,
    });

    const prefsInsert = inserts.find(
      (c) => type(c.values).memberId !== undefined,
    )!;
    const values = type(prefsInsert.values);
    // Structural ownership: the input carries no member id; ctx decides.
    expect(values.orgId).toBe("org_1");
    expect(values.memberId).toBe("member_1");
    expect(values.notifyPostFailed).toBe(false);
    expect(values.notifyPostPublished).toBe(true);
    expect(prefsInsert.onConflictDoUpdate).toBeDefined();

    const audit = inserts.find(
      (c) => type(c.values).action === "notification_prefs.update",
    )!;
    expect(type(audit.values).orgId).toBe("org_1");
    expect(type(audit.values).actorId).toBe("member_1");
    // Audit metadata records only the changed flags.
    expect(type(audit.values).metadata).toEqual({ notifyPostFailed: false });
  });

  it("merges a partial change over the EXISTING row, not the defaults", async () => {
    makeSelectChain(select, [ALL_OFF]);
    captureInserts(insert);
    makeBatch(batch);
    const result = await upsertNotificationPrefs(memberCtx(), {
      notifyPostPublished: true,
    });
    expect(result).toEqual({ ...ALL_OFF, notifyPostPublished: true });
  });

  it("refuses a system ctx before any write", async () => {
    await expect(
      upsertNotificationPrefs(systemCtx(), { notifyPostFailed: false }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(insert).not.toHaveBeenCalled();
  });
});
