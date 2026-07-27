import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getActiveOrgName,
  getPostApprover,
  listOrgAdminsAndOwners,
  listOrgIdsForSweep,
  listOrgMembers,
} from "@/server/dal/org";
import { memberCtx, systemCtx } from "../helpers/ctx";
import { makeSelectChain, renderedWhere } from "../helpers/db-mock";

/**
 * Read-only DAL helpers over the better-auth org tables (AGENTS.md §6) are
 * org-scoped like every other DAL read — a caller can only ever enumerate its
 * own tenant's members. Mock-level, mirroring dal-scoping.test.ts.
 */

const { select } = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock("@/db/db", () => ({ db: { select } }));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("listOrgMembers — org-scoped read of better-auth members", () => {
  it("filters on member.organization_id = ctx.orgId and returns identity + role", async () => {
    const chain = makeSelectChain(select, [
      {
        id: "m1",
        userId: "u1",
        name: "Jordan",
        email: "jordan@example.com",
        role: "creator",
      },
    ]);

    const rows = await listOrgMembers(
      memberCtx({ role: "admin", brandIds: "all" }),
    );

    const query = renderedWhere(chain);
    expect(query.sql).toContain('"member"."organization_id" = $1');
    expect(query.params).toEqual(["org_1"]);
    expect(rows).toEqual([
      {
        id: "m1",
        userId: "u1",
        name: "Jordan",
        email: "jordan@example.com",
        role: "creator",
      },
    ]);
  });
});

describe("getActiveOrgName — org-scoped read of the active org's name", () => {
  it("filters on organization.id = ctx.orgId and returns the name", async () => {
    const chain = makeSelectChain(select, [{ name: "Acme Agency" }]);

    const name = await getActiveOrgName(
      memberCtx({ orgId: "org_1", role: "admin", brandIds: "all" }),
    );

    const query = renderedWhere(chain);
    expect(query.sql).toContain('"organization"."id" = $1');
    expect(query.params).toEqual(["org_1"]);
    expect(name).toBe("Acme Agency");
  });

  it("returns null when the org row is missing (no cross-tenant leak)", async () => {
    makeSelectChain(select, []);

    const name = await getActiveOrgName(
      // A distinct org id so the memoized helper doesn't reuse the prior result.
      memberCtx({ orgId: "org_2", role: "owner", brandIds: "all" }),
    );

    expect(name).toBeNull();
  });
});

describe("getPostApprover — org-scoped internal_approved_by resolution (F3)", () => {
  it("filters on posts org_id = ctx.orgId and the post id", async () => {
    const chain = makeSelectChain(select, [
      { memberId: "m2", name: "Sam", email: "sam@example.com" },
    ]);
    const approver = await getPostApprover(systemCtx(), "post_1");
    const query = renderedWhere(chain);
    expect(query.sql).toContain("org_id");
    expect(query.params).toEqual(["org_1", "post_1"]);
    expect(approver).toEqual({
      memberId: "m2",
      name: "Sam",
      email: "sam@example.com",
    });
  });

  it("returns null when the post is cross-org / never approved / seat removed", async () => {
    makeSelectChain(select, []);
    expect(await getPostApprover(systemCtx(), "post_x")).toBeNull();
  });
});

describe("listOrgAdminsAndOwners — org-scoped admin audience (F3)", () => {
  it("reuses the org-scoped member read and keeps only owner/admin roles", async () => {
    const chain = makeSelectChain(select, [
      { id: "m1", userId: "u1", name: "O", email: "o@x.com", role: "owner" },
      { id: "m2", userId: "u2", name: "A", email: "a@x.com", role: "admin" },
      { id: "m3", userId: "u3", name: "R", email: "r@x.com", role: "approver" },
      { id: "m4", userId: "u4", name: "C", email: "c@x.com", role: "creator" },
      // better-auth comma-joined multi-role string still grants.
      {
        id: "m5",
        userId: "u5",
        name: "M",
        email: "m@x.com",
        role: "member,admin",
      },
    ]);
    const admins = await listOrgAdminsAndOwners(systemCtx());
    const query = renderedWhere(chain);
    expect(query.sql).toContain('"member"."organization_id" = $1');
    expect(query.params).toEqual(["org_1"]);
    expect(admins.map((a) => a.memberId)).toEqual(["m1", "m2", "m5"]);
  });
});

describe("listOrgIdsForSweep — the ONE intentional un-scoped read (D4 sweep)", () => {
  it("enumerates every org id with no org predicate (system-only, no ctx)", async () => {
    // Deliberately un-scoped: the cron orphan sweep has no org context and must
    // list all orgs, then run the ORDINARY org-scoped DAL per org (§6/§13).
    const chain = makeSelectChain(select, [{ id: "org_1" }, { id: "org_2" }]);

    const ids = await listOrgIdsForSweep();

    expect(select).toHaveBeenCalledOnce();
    // No where-clause: it is the documented exception, not a scoping bug.
    expect(chain.where).not.toHaveBeenCalled();
    expect(ids).toEqual(["org_1", "org_2"]);
  });
});
