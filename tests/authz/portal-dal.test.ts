import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getPortalMediaByIds,
  getPortalPost,
  issuePortalToken,
  listClientLinkStatuses,
  portalApprovePost,
  portalRequestChanges,
  revokeClientLink,
} from "@/server/dal/portal";
import { NotFoundError, TransitionError } from "@/server/domain/errors";
import type { PortalCtx } from "@/server/dal/types";
import { memberCtx } from "../helpers/ctx";
import {
  captureInserts,
  captureUpdate,
  makeBatch,
  makeSelectChain,
  renderedSql,
  renderedWhere,
} from "../helpers/db-mock";

/**
 * A8 mock-level tenancy proof for the portal DAL (E4 — the unauthenticated
 * external surface). A PortalCtx acts ONLY within its token's org + brand +
 * `postIds` scope: every read/write binds org_id + brand_id from the ctx and a
 * requested post is intersected with `ctx.postIds` (a post outside the scope
 * 404s before any query). Client decisions write stage='client' attributed to
 * the TOKEN (never a member) + a portal_token audit row; token issuance/revoke
 * are org-scoped + audited.
 */

const { select, insert, update, batch } = vi.hoisted(() => ({
  select: vi.fn(),
  insert: vi.fn(),
  update: vi.fn(),
  batch: vi.fn(),
}));
vi.mock("@/db/db", () => ({ db: { select, insert, update, batch } }));

beforeEach(() => {
  select.mockReset();
  insert.mockReset();
  update.mockReset();
  batch.mockReset();
});

function chainReturning(rows: unknown[]) {
  const chain = {
    from: vi.fn(),
    innerJoin: vi.fn(),
    leftJoin: vi.fn(),
    where: vi.fn(),
    orderBy: vi.fn(),
    limit: vi.fn(),
    then: (f: (v: unknown[]) => unknown, r?: unknown) =>
      Promise.resolve(rows).then(f, r as never),
  } as unknown as { where: ReturnType<typeof vi.fn> } & Record<
    string,
    ReturnType<typeof vi.fn>
  >;
  for (const key of ["from", "innerJoin", "leftJoin", "where", "orderBy"]) {
    chain[key]!.mockReturnValue(chain);
  }
  chain.limit!.mockResolvedValue(rows);
  return chain;
}
function queueSelects(rowsList: unknown[][]) {
  for (const rows of rowsList) select.mockReturnValueOnce(chainReturning(rows));
}
function type(values: unknown) {
  return values as Record<string, unknown>;
}

// An 'approve' token scoped to one brand + one post (the E4 shape).
const portalCtx: PortalCtx = {
  orgId: "org_1",
  brandId: "brand_1",
  tokenId: "tok_1",
  capability: "approve",
  postIds: ["post_1"],
};

const CLIENT_REVIEW_POST = {
  id: "post_1",
  status: "CLIENT_REVIEW",
  currentVersionId: "v1",
};

describe("getPortalPost — token-scoped to org + brand + postIds + CLIENT_REVIEW", () => {
  it("binds org_id, brand_id, the post id and the CLIENT_REVIEW status", async () => {
    const chain = makeSelectChain(select, [
      {
        id: "post_1",
        brandId: "brand_1",
        brandName: "Acme",
        brandLogoUrl: null,
        orgName: "Studio",
        status: "CLIENT_REVIEW",
        content: null,
      },
    ]);
    const post = await getPortalPost(portalCtx, "post_1");
    expect(post?.id).toBe("post_1");
    const { sql, params } = renderedWhere(chain);
    expect(sql).toContain("org_id");
    expect(sql).toContain("brand_id");
    expect(sql).toContain("status");
    expect(params).toContain("org_1");
    expect(params).toContain("brand_1");
    expect(params).toContain("post_1");
    expect(params).toContain("CLIENT_REVIEW");
  });

  it("returns null (no query) for a post outside the token scope", async () => {
    const post = await getPortalPost(portalCtx, "post_OTHER");
    expect(post).toBeNull();
    expect(select).not.toHaveBeenCalled();
  });
});

describe("portalApprovePost — client-stage decision, token-attributed", () => {
  it("approves → APPROVED, writes stage='client' + token id + portal audit", async () => {
    queueSelects([[{ ...CLIENT_REVIEW_POST }], [{ n: 0 }]]); // transition-fetch, round
    const upd = captureUpdate(update, [{ id: "post_1" }]);
    const inserts = captureInserts(insert);
    makeBatch(batch);

    const result = await portalApprovePost(portalCtx, { postId: "post_1" });
    expect(result).toMatchObject({
      id: "post_1",
      status: "APPROVED",
      brandId: "brand_1",
      versionId: "v1",
    });

    // The status update is org + brand scoped.
    const wrote = renderedSql(upd.where!);
    expect(wrote.sql).toContain("org_id");
    expect(wrote.sql).toContain("brand_id");
    expect(type(upd.set).status).toBe("APPROVED");

    // The approvals row is client-stage, token-attributed, org from ctx.
    const approval = inserts.find((c) => "postVersionId" in type(c.values));
    expect(type(approval!.values).stage).toBe("client");
    expect(type(approval!.values).decidedByTokenId).toBe("tok_1");
    expect(type(approval!.values).decidedByMemberId).toBeUndefined();
    expect(type(approval!.values).orgId).toBe("org_1");
    expect(type(approval!.values).postVersionId).toBe("v1");

    // The audit row is a portal_token actor.
    const audit = inserts.find(
      (c) => type(c.values).action === "post.client_approve",
    );
    expect(type(audit!.values).actorType).toBe("portal_token");
    expect(type(audit!.values).actorId).toBe("tok_1");
    expect(type(audit!.values).orgId).toBe("org_1");
  });

  it("404s a post outside the token scope BEFORE any query", async () => {
    await expect(
      portalApprovePost(portalCtx, { postId: "post_OTHER" }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(select).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("rejects a non-CLIENT_REVIEW post via the state machine", async () => {
    queueSelects([[{ ...CLIENT_REVIEW_POST, status: "DRAFT" }]]);
    captureUpdate(update, [{ id: "post_1" }]);
    makeBatch(batch);
    await expect(
      portalApprovePost(portalCtx, { postId: "post_1" }),
    ).rejects.toBeInstanceOf(TransitionError);
    expect(update).not.toHaveBeenCalled();
  });

  it("compare-and-swaps status: a raced 0-row update → TransitionError", async () => {
    queueSelects([[{ ...CLIENT_REVIEW_POST }], [{ n: 0 }]]);
    // The status changed between the read and the write → UPDATE matches 0 rows.
    const upd = captureUpdate(update, []);
    captureInserts(insert);
    makeBatch(batch);
    await expect(
      portalApprovePost(portalCtx, { postId: "post_1" }),
    ).rejects.toBeInstanceOf(TransitionError);
    // The UPDATE guards on the status we read (compare-and-swap).
    const wrote = renderedSql(upd.where!);
    expect(wrote.params).toContain("CLIENT_REVIEW");
  });
});

describe("portalRequestChanges — client-stage changes_requested", () => {
  it("→ CHANGES_REQUESTED, records the note + a portal audit", async () => {
    queueSelects([[{ ...CLIENT_REVIEW_POST }], [{ n: 1 }]]);
    const upd = captureUpdate(update, [{ id: "post_1" }]);
    const inserts = captureInserts(insert);
    makeBatch(batch);

    const result = await portalRequestChanges(portalCtx, {
      postId: "post_1",
      note: "please fix the logo",
    });
    expect(result.status).toBe("CHANGES_REQUESTED");
    expect(type(upd.set).status).toBe("CHANGES_REQUESTED");
    const approval = inserts.find((c) => "postVersionId" in type(c.values));
    expect(type(approval!.values).decision).toBe("changes_requested");
    expect(type(approval!.values).stage).toBe("client");
    expect(type(approval!.values).note).toBe("please fix the logo");
    expect(
      inserts.some(
        (c) => type(c.values).action === "post.client_request_changes",
      ),
    ).toBe(true);
  });
});

describe("getPortalMediaByIds — token org + brand scoped", () => {
  it("binds org_id + brand_id from the ctx", async () => {
    const chain = makeSelectChain(select, []);
    await getPortalMediaByIds(portalCtx, ["m1"]);
    const { sql, params } = renderedWhere(chain);
    expect(sql).toContain("org_id");
    expect(sql).toContain("brand_id");
    expect(params).toContain("org_1");
    expect(params).toContain("brand_1");
  });

  it("no query for an empty id list", async () => {
    expect(await getPortalMediaByIds(portalCtx, [])).toEqual([]);
    expect(select).not.toHaveBeenCalled();
  });
});

// owner/admin/approver-shaped ctx (full brand access) for the agency-side ops.
const adminCtx = memberCtx({ role: "admin", brandIds: "all" });

describe("issuePortalToken — revokes prior, inserts hashed token, audits", () => {
  it("stores only a hash + scope, attributes createdBy, audits the issue atomically", async () => {
    captureUpdate(update); // the revoke-prior update
    const inserts = captureInserts(insert);
    makeBatch(batch); // insert + audit run in one atomic batch (app-side id)

    const result = await issuePortalToken(adminCtx, {
      brandId: "brand_1",
      postId: "post_1",
    });
    // The id is app-generated (so insert + audit batch atomically), returned as-is.
    expect(typeof result.tokenId).toBe("string");
    expect(typeof result.raw).toBe("string");
    expect(result.raw.length).toBeGreaterThan(0);

    const token = inserts.find((c) => "tokenHash" in type(c.values));
    expect(type(token!.values).id).toBe(result.tokenId);
    expect(type(token!.values).orgId).toBe("org_1");
    expect(type(token!.values).capability).toBe("approve");
    expect(type(token!.values).scope).toEqual({ postIds: ["post_1"] });
    expect(typeof type(token!.values).tokenHash).toBe("string");
    // The raw token is never a column value (only its hash is stored).
    expect(type(token!.values).tokenHash).not.toBe(result.raw);
    expect(type(token!.values).createdBy).toBe("member_1");

    // The audit row is in the same batch and references the same token id.
    const audit = inserts.find(
      (c) => type(c.values).action === "portal_token.issue",
    );
    expect(type(audit!.values).entityId).toBe(result.tokenId);
  });

  it("attributes a system-issued token to no member (createdBy null)", async () => {
    captureUpdate(update);
    const inserts = captureInserts(insert);
    makeBatch(batch);
    await issuePortalToken(
      { orgId: "org_1", role: "system", brandIds: "all", jobName: "j" },
      { brandId: "brand_1", postId: "post_1" },
    );
    const token = inserts.find((c) => "tokenHash" in type(c.values));
    expect(type(token!.values).createdBy).toBeNull();
  });
});

describe("revokeClientLink — org-scoped revoke + audit (atomic)", () => {
  it("marks the post's active token revoked, org + brand scoped", async () => {
    const upd = captureUpdate(update, [{ id: "tok_1" }]);
    const inserts = captureInserts(insert);
    makeBatch(batch);

    const { revoked } = await revokeClientLink(adminCtx, {
      brandId: "brand_1",
      postId: "post_1",
    });
    expect(revoked).toBe(1);
    const wrote = renderedSql(upd.where!);
    expect(wrote.sql).toContain("org_id");
    expect(wrote.params).toContain("org_1");
    expect(type(upd.set).revokedAt).toBeInstanceOf(Date);
    expect(
      inserts.some((c) => type(c.values).action === "portal_token.revoke"),
    ).toBe(true);
  });
});

describe("listClientLinkStatuses — org-scoped batch active-token read", () => {
  // post ids are real uuids — the scope is validated with approveScopeSchema.
  const P1 = "11111111-1111-4111-8111-111111111111";

  it("returns active + expiry for posts with a live token, org-scoped", async () => {
    const exp = new Date(Date.now() + 60_000);
    const chain = makeSelectChain(select, [
      { scope: { postIds: [P1] }, expiresAt: exp },
    ]);
    const statuses = await listClientLinkStatuses(adminCtx, [P1]);
    expect(statuses.get(P1)).toEqual({ active: true, expiresAt: exp });
    const { sql, params } = renderedWhere(chain);
    expect(sql).toContain("org_id");
    expect(params).toContain("org_1");
  });

  it("omits posts with no live token (absent from the map)", async () => {
    makeSelectChain(select, []);
    const statuses = await listClientLinkStatuses(adminCtx, [P1]);
    expect(statuses.has(P1)).toBe(false);
  });

  it("no query for an empty post list", async () => {
    const statuses = await listClientLinkStatuses(adminCtx, []);
    expect(statuses.size).toBe(0);
    expect(select).not.toHaveBeenCalled();
  });

  it("brand-scopes the query for a brand-narrowed caller (§6.4)", async () => {
    const chain = makeSelectChain(select, []);
    await listClientLinkStatuses(
      memberCtx({ role: "creator", brandIds: ["brand_1"] }),
      [P1],
    );
    const { sql, params } = renderedWhere(chain);
    expect(sql).toContain("brand_id");
    expect(params).toContain("brand_1");
  });

  it("maps every post in a multi-post token's scope, not just the first", async () => {
    const P2 = "22222222-2222-4222-8222-222222222222";
    const exp = new Date(Date.now() + 60_000);
    makeSelectChain(select, [{ scope: { postIds: [P1, P2] }, expiresAt: exp }]);
    const statuses = await listClientLinkStatuses(adminCtx, [P1, P2]);
    expect(statuses.get(P1)).toEqual({ active: true, expiresAt: exp });
    expect(statuses.get(P2)).toEqual({ active: true, expiresAt: exp });
  });
});
