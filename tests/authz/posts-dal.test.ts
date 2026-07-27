import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyPublishOutcome,
  approvePost,
  countPendingReview,
  createDraft,
  getDraftById,
  getPostForSchedule,
  listPostPlatformTargets,
  listPostsForBrand,
  listPostsForCalendar,
  listPostsForReview,
  persistZernioPostId,
  requestChanges,
  reschedulePost,
  revertSchedule,
  schedulePost,
  submitPost,
  updateDraft,
} from "@/server/dal/posts";
import { ForbiddenError, NotFoundError } from "@/server/domain/errors";
import { memberCtx, systemCtx } from "../helpers/ctx";
import {
  captureDelete,
  captureInserts,
  captureUpdate,
  captureUpdates,
  makeBatch,
  makeSelectChain,
  renderedSql,
  renderedWhere,
} from "../helpers/db-mock";
import type { SQL } from "drizzle-orm";

/**
 * A8 mock-level tenancy proof for the posts DAL (C1 + E1 transitions). Every
 * exported query renders an org_id predicate bound to ctx.orgId; every write
 * sets org_id from the ctx (never input); brand access is asserted (creators
 * 404 on unassigned brands); the E1 state transitions audit + enforce the §5
 * self-approval rule. Adding a method here is the tests/authz/README.md checklist.
 */

const {
  select,
  insert,
  update,
  batch,
  delete: del,
} = vi.hoisted(() => ({
  select: vi.fn(),
  insert: vi.fn(),
  update: vi.fn(),
  batch: vi.fn(),
  delete: vi.fn(),
}));
vi.mock("@/db/db", () => ({
  db: { select, insert, update, batch, delete: del },
}));

beforeEach(() => {
  // mockReset (not clearAllMocks) so any unconsumed mockReturnValueOnce queue
  // from a test that threw early (e.g. self-approval blocked before its last
  // select) can't bleed into the next test. Each test re-primes its mocks.
  select.mockReset();
  insert.mockReset();
  update.mockReset();
  batch.mockReset();
  del.mockReset();
});

/**
 * A thenable/chainable select result mirroring makeSelectChain, queued so a
 * method that runs several selects (approve: post → brand → org-settings →
 * round) gets a distinct result per call via select.mockReturnValueOnce.
 */
function chainReturning(rows: unknown[]) {
  const chain = {
    from: vi.fn(),
    innerJoin: vi.fn(),
    leftJoin: vi.fn(),
    where: vi.fn(),
    groupBy: vi.fn(),
    orderBy: vi.fn(),
    limit: vi.fn(),
    then: (f: (v: unknown[]) => unknown, r?: unknown) =>
      Promise.resolve(rows).then(f, r as never),
  } as unknown as { where: ReturnType<typeof vi.fn> } & Record<
    string,
    ReturnType<typeof vi.fn>
  >;
  for (const key of [
    "from",
    "innerJoin",
    "leftJoin",
    "where",
    "groupBy",
    "orderBy",
  ]) {
    chain[key]!.mockReturnValue(chain);
  }
  chain.limit!.mockResolvedValue(rows);
  return chain;
}

function queueSelects(rowsList: unknown[][]) {
  for (const rows of rowsList) select.mockReturnValueOnce(chainReturning(rows));
}

const POST_ROW = {
  id: "post_1",
  brandId: "brand_1",
  status: "IN_REVIEW",
  currentVersionId: "v1",
  createdBy: "member_2",
};

// owner/admin/approver-shaped ctx (full brand access).
const adminCtx = memberCtx({ role: "admin", brandIds: "all" });

const CONTENT = {
  targets: ["instagram" as const],
  variants: { instagram: { caption: "hello" } },
};

function type(values: unknown) {
  return values as Record<string, unknown>;
}

describe("getDraftById — org scoping is structurally present", () => {
  it("filters on org_id = ctx.orgId and post id", async () => {
    const chain = makeSelectChain(select, [
      { id: "post_1", brandId: "brand_1", status: "DRAFT", content: null },
    ]);
    await getDraftById(adminCtx, "post_1");
    const { sql, params } = renderedWhere(chain);
    expect(sql).toContain("org_id");
    expect(params).toContain("org_1");
    expect(params).toContain("post_1");

    // The current-version leftJoin is itself org-scoped (tenancy on the join,
    // not just the outer where) — a cross-org version can't leak in.
    expect(chain.leftJoin).toHaveBeenCalledOnce();
    const joinCond = renderedSql(chain.leftJoin.mock.calls[0]![1] as SQL);
    expect(joinCond.sql).toContain("org_id");
    expect(joinCond.params).toContain("org_1");
  });

  it("404s when no row matches (nonexistent / cross-org)", async () => {
    makeSelectChain(select, []);
    await expect(getDraftById(adminCtx, "post_x")).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});

describe("createDraft — writes org_id from ctx and audits", () => {
  it("sets org_id on the post and version inserts and audits post.create", async () => {
    const inserts = captureInserts(insert, [{ id: "post_1" }]);
    captureUpdate(update);
    const result = await createDraft(adminCtx, {
      brandId: "brand_1",
      content: CONTENT,
    });
    expect(result).toEqual({ id: "post_1" });

    const postInsert = inserts.find((c) => "status" in type(c.values));
    expect(type(postInsert!.values).orgId).toBe("org_1");
    // org comes from ctx, not from any input.
    expect(type(postInsert!.values).brandId).toBe("brand_1");

    const versionInsert = inserts.find((c) => "versionNo" in type(c.values));
    expect(type(versionInsert!.values).orgId).toBe("org_1");

    expect(inserts.some((c) => type(c.values).action === "post.create")).toBe(
      true,
    );
  });

  it("404s (before any insert) when attached media isn't this brand's (C4)", async () => {
    // getMediaByIds returns an asset scoped to the org but a DIFFERENT brand —
    // validatedMediaIds must reject it so foreign refs never reach media_ids.
    makeSelectChain(select, [{ id: "media_x", brandId: "brand_2" }]);
    const inserts = captureInserts(insert, [{ id: "post_1" }]);
    await expect(
      createDraft(adminCtx, {
        brandId: "brand_1",
        content: {
          targets: ["instagram" as const],
          variants: { instagram: { caption: "x", mediaIds: ["media_x"] } },
        },
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(inserts).toHaveLength(0);
  });
});

describe("updateDraft — appends an immutable version, DRAFT-only", () => {
  it("inserts a new version with org_id from ctx and audits post.update", async () => {
    makeSelectChain(select, [
      {
        id: "post_1",
        brandId: "brand_1",
        status: "DRAFT",
        currentVersionId: "v1",
        content: null,
        versionNo: 2,
      },
    ]);
    const inserts = captureInserts(insert, [{ id: "v3" }]);
    captureUpdate(update);

    const result = await updateDraft(adminCtx, {
      postId: "post_1",
      content: CONTENT,
    });
    expect(result).toEqual({ id: "post_1" });

    const versionInsert = inserts.find((c) => "versionNo" in type(c.values));
    expect(type(versionInsert!.values).orgId).toBe("org_1");
    // Immutability: a NEW version number, never an UPDATE of an existing row.
    expect(type(versionInsert!.values).versionNo).toBe(3);
    expect(inserts.some((c) => type(c.values).action === "post.update")).toBe(
      true,
    );
  });

  it("rejects editing a non-DRAFT post (ForbiddenError) and writes nothing", async () => {
    makeSelectChain(select, [
      { id: "post_1", brandId: "brand_1", status: "APPROVED", content: null },
    ]);
    const inserts = captureInserts(insert);
    captureUpdate(update);
    await expect(
      updateDraft(adminCtx, { postId: "post_1", content: CONTENT }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    // No new version, no pointer update, no audit — the guard runs first.
    expect(inserts).toHaveLength(0);
    expect(update).not.toHaveBeenCalled();
  });

  it("404s on a cross-org / nonexistent post before any write", async () => {
    makeSelectChain(select, []);
    const inserts = captureInserts(insert);
    captureUpdate(update);
    await expect(
      updateDraft(adminCtx, { postId: "post_x", content: CONTENT }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(inserts).toHaveLength(0);
    expect(update).not.toHaveBeenCalled();
  });
});

describe("updateDraft — E1 edit-revert of a CHANGES_REQUESTED post (§5)", () => {
  it("reverts status to DRAFT and audits the edit", async () => {
    makeSelectChain(select, [
      {
        id: "post_1",
        brandId: "brand_1",
        status: "CHANGES_REQUESTED",
        currentVersionId: "v1",
        content: null,
        versionNo: 2,
      },
    ]);
    const inserts = captureInserts(insert, [{ id: "v3" }]);
    const upd = captureUpdate(update);

    await updateDraft(adminCtx, { postId: "post_1", content: CONTENT });

    // The version-pointer update also flips status back to DRAFT.
    expect(type(upd.set).status).toBe("DRAFT");
    const auditInsert = inserts.find(
      (c) => type(c.values).action === "post.update",
    );
    expect(type(auditInsert!.values).orgId).toBe("org_1");
  });
});

describe("submitPost — DRAFT → IN_REVIEW, org-scoped + audited", () => {
  it("scopes the read + update to org_id and audits post.submit", async () => {
    const chain = makeSelectChain(select, [{ ...POST_ROW, status: "DRAFT" }]);
    const upd = captureUpdate(update, [{ id: "post_1" }]);
    const inserts = captureInserts(insert);
    makeBatch(batch);

    const result = await submitPost(adminCtx, { postId: "post_1" });
    expect(result).toEqual({ id: "post_1", status: "IN_REVIEW" });

    // The scoped fetch filters on org_id + the post id.
    const read = renderedWhere(chain);
    expect(read.sql).toContain("org_id");
    expect(read.params).toContain("org_1");
    // The status update is org-scoped too (belt AND suspenders, §6.4).
    const wrote = renderedSql(upd.where!);
    expect(wrote.sql).toContain("org_id");
    expect(wrote.params).toContain("org_1");
    expect(type(upd.set).status).toBe("IN_REVIEW");
    // The audit insert (in the same batch) carries org_id + the right action.
    const audit = inserts.find((c) => type(c.values).action === "post.submit");
    expect(type(audit!.values).orgId).toBe("org_1");
  });

  it("rejects submitting a non-DRAFT post (TransitionError) with no write", async () => {
    makeSelectChain(select, [{ ...POST_ROW, status: "IN_REVIEW" }]);
    captureUpdate(update, [{ id: "post_1" }]);
    makeBatch(batch);
    await expect(
      submitPost(adminCtx, { postId: "post_1" }),
    ).rejects.toMatchObject({ code: "TRANSITION" });
    expect(update).not.toHaveBeenCalled();
  });

  it("404s a cross-org / nonexistent post before any write", async () => {
    makeSelectChain(select, []);
    makeBatch(batch);
    await expect(
      submitPost(adminCtx, { postId: "post_x" }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(update).not.toHaveBeenCalled();
  });
});

describe("approvePost — records the decision, enforces self-approval (§5)", () => {
  // Selects, in order: post → brand → org-settings → next-round.
  function primeApproveSelects(opts: {
    post?: Record<string, unknown>;
    requiresClientApproval?: boolean;
    allowSelfApproval?: boolean;
    round?: number;
  }) {
    queueSelects([
      [{ ...POST_ROW, ...opts.post }],
      [
        {
          id: "brand_1",
          orgId: "org_1",
          requiresClientApproval: opts.requiresClientApproval ?? false,
        },
      ],
      [{ allowSelfApproval: opts.allowSelfApproval ?? false }],
      [{ n: (opts.round ?? 1) - 1 }],
    ]);
  }

  it("approves → APPROVED, writes org_id on the approval + audits post.approve", async () => {
    primeApproveSelects({ requiresClientApproval: false });
    const upd = captureUpdate(update, [{ id: "post_1" }]);
    const inserts = captureInserts(insert);
    makeBatch(batch);

    const result = await approvePost(adminCtx, { postId: "post_1" });
    expect(result).toEqual({ id: "post_1", status: "APPROVED" });

    // The status update is org-scoped and stamps internal_approved_by.
    const wrote = renderedSql(upd.where!);
    expect(wrote.sql).toContain("org_id");
    expect(type(upd.set).status).toBe("APPROVED");
    expect(type(upd.set).internalApprovedBy).toBe("member_1");
    // The approvals insert carries org_id from ctx + binds to the version (§5).
    const approval = inserts.find((c) => "postVersionId" in type(c.values));
    expect(type(approval!.values).orgId).toBe("org_1");
    expect(type(approval!.values).postVersionId).toBe("v1");
    expect(type(approval!.values).stage).toBe("internal");
    expect(type(approval!.values).decidedByMemberId).toBe("member_1");
    expect(inserts.some((c) => type(c.values).action === "post.approve")).toBe(
      true,
    );
  });

  it("routes to CLIENT_REVIEW when the brand requires client approval (D2)", async () => {
    primeApproveSelects({ requiresClientApproval: true });
    captureUpdate(update, [{ id: "post_1" }]);
    captureInserts(insert);
    makeBatch(batch);
    const result = await approvePost(adminCtx, { postId: "post_1" });
    expect(result.status).toBe("CLIENT_REVIEW");
  });

  it("blocks approving your OWN post when self-approval is off (§5)", async () => {
    // createdBy === ctx.memberId, allow_self_approval = false → Forbidden.
    primeApproveSelects({
      post: { createdBy: "member_1" },
      allowSelfApproval: false,
    });
    const upd = captureUpdate(update, [{ id: "post_1" }]);
    makeBatch(batch);
    await expect(
      approvePost(memberCtx({ role: "admin", brandIds: "all" }), {
        postId: "post_1",
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    // Rejected before the transition batch — nothing written.
    expect(update).not.toHaveBeenCalled();
    void upd;
  });

  it("allows self-approval when the org enables it", async () => {
    primeApproveSelects({
      post: { createdBy: "member_1" },
      allowSelfApproval: true,
    });
    captureUpdate(update, [{ id: "post_1" }]);
    captureInserts(insert);
    makeBatch(batch);
    const result = await approvePost(adminCtx, { postId: "post_1" });
    expect(result.status).toBe("APPROVED");
  });
});

describe("requestChanges — IN_REVIEW → CHANGES_REQUESTED, org-scoped + audited", () => {
  it("records a changes_requested decision with the note and audits", async () => {
    queueSelects([[{ ...POST_ROW }], [{ n: 0 }]]);
    const upd = captureUpdate(update, [{ id: "post_1" }]);
    const inserts = captureInserts(insert);
    makeBatch(batch);

    const result = await requestChanges(adminCtx, {
      postId: "post_1",
      note: "tighten the hook",
    });
    expect(result.status).toBe("CHANGES_REQUESTED");

    const wrote = renderedSql(upd.where!);
    expect(wrote.sql).toContain("org_id");
    const approval = inserts.find((c) => "postVersionId" in type(c.values));
    expect(type(approval!.values).orgId).toBe("org_1");
    expect(type(approval!.values).decision).toBe("changes_requested");
    expect(type(approval!.values).note).toBe("tighten the hook");
    expect(
      inserts.some((c) => type(c.values).action === "post.request_changes"),
    ).toBe(true);
  });
});

describe("listPostsForReview — cross-brand review queue (E2)", () => {
  it("scopes to org_id and the brand allowlist, not org-wide", async () => {
    const chain = makeSelectChain(select, []);
    await listPostsForReview(adminCtx, { brandIds: ["brand_1"] });
    const { sql, params } = renderedWhere(chain);
    expect(sql).toContain("org_id");
    expect(params).toContain("org_1");
    expect(params).toContain("brand_1");
    // An admin assigned only to brand_1 must NOT silently see another brand.
    expect(params).not.toContain("brand_2");
  });

  it("an empty allowlist yields no rows, still org-scoped", async () => {
    const chain = makeSelectChain(select, []);
    const result = await listPostsForReview(adminCtx, { brandIds: [] });
    expect(result).toEqual([]);
    // inArray(brand_id, []) renders SQL false (scope.ts contract); org scope holds.
    expect(renderedWhere(chain).sql).toContain("org_id");
  });

  it("a selected workspace narrows within the allowlist", async () => {
    const chain = makeSelectChain(select, []);
    await listPostsForReview(adminCtx, {
      brandIds: ["brand_1", "brand_2"],
      brandId: "brand_2",
    });
    const { params } = renderedWhere(chain);
    expect(params).toContain("brand_2");
    expect(params).not.toContain("brand_1");
  });

  it("a workspace selection OUTSIDE the allowlist yields no rows (DAL backstop)", async () => {
    const chain = makeSelectChain(select, []);
    const result = await listPostsForReview(adminCtx, {
      brandIds: ["brand_1"],
      brandId: "brand_2", // not in the allowlist — must not widen visibility
    });
    expect(result).toEqual([]);
    // brandFilter resolves to [] → inArray(brand_id, []) → SQL false.
    expect(renderedWhere(chain).params).not.toContain("brand_2");
  });

  it("the brand join is org-scoped (no cross-org workspace-name leak)", async () => {
    const chain = makeSelectChain(select, []);
    await listPostsForReview(adminCtx, { brandIds: ["brand_1"] });
    const joinCond = renderedSql(chain.innerJoin.mock.calls[0]![1] as SQL);
    expect(joinCond.sql).toContain("org_id");
    expect(joinCond.params).toContain("org_1");
  });

  it("countPendingReview scopes to org_id + allowlist + review statuses", async () => {
    const chain = makeSelectChain(select, [{ n: 2 }]);
    const n = await countPendingReview(adminCtx, ["brand_1"]);
    expect(n).toBe(2);
    const { sql, params } = renderedWhere(chain);
    expect(sql).toContain("org_id");
    expect(params).toContain("org_1");
    expect(params).toContain("brand_1");
    expect(params).toContain("IN_REVIEW");
    expect(params).toContain("CLIENT_REVIEW");
  });

  it("countPendingReview with an empty allowlist → 0, still org-scoped", async () => {
    const chain = makeSelectChain(select, [{ n: 0 }]);
    expect(await countPendingReview(adminCtx, [])).toBe(0);
    expect(renderedWhere(chain).sql).toContain("org_id");
  });

  it("the platform filter keeps only posts targeting that platform", async () => {
    const reviewRow = (id: string, platform: "instagram" | "facebook") => ({
      id,
      brandId: "brand_1",
      brandName: "Brand One",
      status: "IN_REVIEW",
      content: {
        targets: [platform],
        variants: { [platform]: { caption: "c" } },
      },
      createdAt: new Date(0),
      createdByName: "Someone",
    });
    makeSelectChain(select, [
      reviewRow("p_ig", "instagram"),
      reviewRow("p_fb", "facebook"),
    ]);
    const result = await listPostsForReview(adminCtx, {
      brandIds: ["brand_1"],
      platform: "facebook",
    });
    expect(result.map((r) => r.id)).toEqual(["p_fb"]);
  });
});

describe("posts DAL — brand access is enforced for creators", () => {
  const creatorCtx = memberCtx(); // creator, brandIds ["brand_1"]

  it("createDraft 404s on an unassigned brand (before any insert)", async () => {
    const inserts = captureInserts(insert, [{ id: "post_1" }]);
    await expect(
      createDraft(creatorCtx, { brandId: "brand_2", content: CONTENT }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(inserts).toHaveLength(0);
  });

  it("getDraftById 404s when the post belongs to an unassigned brand", async () => {
    makeSelectChain(select, [
      { id: "post_1", brandId: "brand_2", status: "DRAFT", content: null },
    ]);
    await expect(getDraftById(creatorCtx, "post_1")).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});

describe("schedulePost — APPROVED → SCHEDULED, materializes post_platforms (F1)", () => {
  it("scopes the update, writes org_id on every post_platforms row, audits post.schedule", async () => {
    makeSelectChain(select, [{ ...POST_ROW, status: "APPROVED" }]);
    const upd = captureUpdate(update, [{ id: "post_1" }]);
    const inserts = captureInserts(insert);
    makeBatch(batch);

    const when = new Date("2026-08-01T16:00:00.000Z");
    const result = await schedulePost(adminCtx, {
      postId: "post_1",
      scheduledForUtc: when,
      tz: "America/Los_Angeles",
      socialAccountIds: ["acc_1", "acc_2"],
    });
    expect(result).toEqual({ id: "post_1", status: "SCHEDULED" });

    // The status update is org-scoped, snapshots the schedule, and CASes on the
    // READ status (APPROVED) so a raced edit→DRAFT can't be stamped SCHEDULED.
    const wrote = renderedSql(upd.where!);
    expect(wrote.sql).toContain("org_id");
    expect(wrote.params).toContain("org_1");
    expect(wrote.params).toContain("APPROVED");
    expect(type(upd.set).status).toBe("SCHEDULED");
    expect(type(upd.set).scheduledFor).toBe(when);
    expect(type(upd.set).scheduledTz).toBe("America/Los_Angeles");

    // One post_platforms row per account — all org_id from ctx, brand from the post.
    const platformInsert = inserts.find((c) => Array.isArray(c.values));
    const rows = platformInsert!.values as Record<string, unknown>[];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.orgId).toBe("org_1");
      expect(row.brandId).toBe("brand_1");
      expect(row.postId).toBe("post_1");
      expect(row.publishStatus).toBe("pending");
    }
    expect(rows.map((r) => r.socialAccountId)).toEqual(["acc_1", "acc_2"]);
    const audit = inserts.find(
      (c) => type(c.values).action === "post.schedule",
    );
    expect(type(audit!.values).orgId).toBe("org_1");
  });

  it("rejects scheduling a non-APPROVED post (TransitionError), no write", async () => {
    makeSelectChain(select, [{ ...POST_ROW, status: "DRAFT" }]);
    captureUpdate(update, [{ id: "post_1" }]);
    makeBatch(batch);
    await expect(
      schedulePost(adminCtx, {
        postId: "post_1",
        scheduledForUtc: new Date(),
        tz: "UTC",
        socialAccountIds: ["acc_1"],
      }),
    ).rejects.toMatchObject({ code: "TRANSITION" });
    expect(update).not.toHaveBeenCalled();
  });

  it("404s a cross-org / nonexistent post before any write", async () => {
    makeSelectChain(select, []);
    makeBatch(batch);
    await expect(
      schedulePost(adminCtx, {
        postId: "post_x",
        scheduledForUtc: new Date(),
        tz: "UTC",
        socialAccountIds: ["acc_1"],
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(update).not.toHaveBeenCalled();
  });

  it("throws TransitionError when the status CAS matches 0 rows (raced edit)", async () => {
    // Read sees APPROVED, but a concurrent edit reverted it to DRAFT before the
    // commit → the CAS update matches 0 rows → we refuse rather than stamp
    // SCHEDULED onto now-unapproved content.
    makeSelectChain(select, [{ ...POST_ROW, status: "APPROVED" }]);
    captureUpdate(update, []); // 0-row CAS
    captureInserts(insert);
    makeBatch(batch);
    await expect(
      schedulePost(adminCtx, {
        postId: "post_1",
        scheduledForUtc: new Date("2026-08-01T16:00:00.000Z"),
        tz: "UTC",
        socialAccountIds: ["acc_1"],
      }),
    ).rejects.toMatchObject({ code: "TRANSITION" });
  });

  it("creator on an unassigned brand is refused before any write", async () => {
    // getPostForTransition fetches the row (org-scoped) then assertBrandAccess
    // rejects a creator not assigned to the post's brand (404 shape, §7).
    makeSelectChain(select, [
      { ...POST_ROW, brandId: "brand_2", status: "APPROVED" },
    ]);
    captureUpdate(update, [{ id: "post_1" }]);
    makeBatch(batch);
    await expect(
      schedulePost(memberCtx(), {
        postId: "post_1",
        scheduledForUtc: new Date(),
        tz: "UTC",
        socialAccountIds: ["acc_1"],
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(update).not.toHaveBeenCalled();
  });

  it("rejects an empty socialAccountIds set with no write", async () => {
    // The action always resolves ≥1 account; an empty set is a caller bug and
    // must never materialize a scheduled-but-target-less post.
    makeSelectChain(select, [{ ...POST_ROW, status: "APPROVED" }]);
    captureUpdate(update, [{ id: "post_1" }]);
    const inserts = captureInserts(insert);
    makeBatch(batch);
    await expect(
      schedulePost(adminCtx, {
        postId: "post_1",
        scheduledForUtc: new Date("2026-08-01T16:00:00.000Z"),
        tz: "UTC",
        socialAccountIds: [],
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(update).not.toHaveBeenCalled();
    expect(inserts).toHaveLength(0);
  });
});

describe("persistZernioPostId — SCHEDULED CAS + audit (F1)", () => {
  it("updates org-scoped + status=SCHEDULED, audits post.zernio_created", async () => {
    const upd = captureUpdate(update, [{ id: "post_1" }]);
    const inserts = captureInserts(insert);
    makeBatch(batch);
    const result = await persistZernioPostId(systemCtx(), {
      postId: "post_1",
      zernioPostId: "zp_1",
    });
    expect(result).toEqual({ applied: true });
    const wrote = renderedSql(upd.where!);
    expect(wrote.sql).toContain("org_id");
    // Compare-and-swap: only a still-SCHEDULED post gets the id.
    expect(wrote.params).toContain("SCHEDULED");
    expect(type(upd.set).zernioPostId).toBe("zp_1");
    expect(
      inserts.some((c) => type(c.values).action === "post.zernio_created"),
    ).toBe(true);
  });

  it("returns applied:false (no throw) when the CAS matches 0 rows", async () => {
    captureUpdate(update, []); // raced out of SCHEDULED
    captureInserts(insert);
    makeBatch(batch);
    const result = await persistZernioPostId(systemCtx(), {
      postId: "post_1",
      zernioPostId: "zp_1",
    });
    expect(result).toEqual({ applied: false });
  });
});

describe("applyPublishOutcome — webhook-owned terminal edges (F3)", () => {
  const PUBLISH_RESULT = {
    event: "post.published" as const,
    receivedAt: "2026-07-27T10:00:05Z",
    platforms: [
      {
        platform: "instagram",
        status: "published",
        publishedUrl: "https://instagram.com/p/abc",
      },
    ],
  };

  it("publish_succeed: org-scoped CAS on the read status, platform rows updated, audited — schedule columns untouched", async () => {
    makeSelectChain(select, [{ ...POST_ROW, status: "SCHEDULED" }]);
    const updates = captureUpdates(update, [{ id: "post_1" }]);
    const inserts = captureInserts(insert);
    makeBatch(batch);

    const publishedAt = new Date("2026-07-27T10:00:05Z");
    const result = await applyPublishOutcome(systemCtx(), {
      postId: "post_1",
      action: "publish_succeed",
      publishResult: PUBLISH_RESULT,
      platformOutcomes: [
        {
          socialAccountId: "acc_1",
          status: "published",
          publishedUrl: "https://instagram.com/p/abc",
          publishedAt,
        },
      ],
    });
    expect(result).toEqual({ applied: true, status: "PUBLISHED" });

    // Post-level update: org-scoped + CAS'd on the READ status (SCHEDULED).
    // (Statements are captured in construction order — platform updates are
    // built first — so select by payload, not index.)
    const postUpdate = updates.find((u) => type(u.set).status !== undefined)!;
    const wrote = renderedSql(postUpdate.where!);
    expect(wrote.sql).toContain("org_id");
    expect(wrote.params).toContain("org_1");
    expect(wrote.params).toContain("SCHEDULED");
    expect(type(postUpdate.set).status).toBe("PUBLISHED");
    expect(type(postUpdate.set).publishResult).toEqual(PUBLISH_RESULT);
    // The F2 calendar constraint, asserted: terminal statuses must never
    // clear the schedule snapshot or the Zernio id.
    expect(postUpdate.set).not.toHaveProperty("scheduledFor");
    expect(postUpdate.set).not.toHaveProperty("scheduledTz");
    expect(postUpdate.set).not.toHaveProperty("zernioPostId");

    // Per-platform row: org-scoped, pinned to the account, idempotent on
    // pre-terminal statuses, and EXISTS-gated on the post carrying the NEXT
    // status (the M2 sibling-atomicity fix for this writer). The gate MUST
    // bind `next` (PUBLISHED), not the read status: the posts UPDATE runs
    // first in the same db.batch transaction, so the read status is already
    // gone on exactly the success path (fable review B1).
    const platformUpdate = updates.find(
      (u) => type(u.set).publishStatus !== undefined,
    )!;
    const platformWhere = renderedSql(platformUpdate.where!);
    expect(platformWhere.sql).toContain("org_id");
    expect(platformWhere.params).toContain("org_1");
    expect(platformWhere.params).toContain("acc_1");
    expect(platformWhere.params).toContain("pending");
    expect(platformWhere.params).toContain("publishing");
    expect(platformWhere.sql).toContain("EXISTS");
    expect(platformWhere.params).toContain("PUBLISHED");
    expect(platformWhere.params).not.toContain("SCHEDULED");
    expect(type(platformUpdate.set).publishStatus).toBe("published");
    expect(type(platformUpdate.set).publishedAt).toBe(publishedAt);

    const audit = inserts.find(
      (c) => type(c.values).action === "post.publish_succeeded",
    );
    expect(type(audit!.values).orgId).toBe("org_1");
    expect(type(audit!.values).actorType).toBe("system");
  });

  it("publish_fail: FAILED + publish_error recorded, audited post.publish_failed", async () => {
    makeSelectChain(select, [{ ...POST_ROW, status: "SCHEDULED" }]);
    const updates = captureUpdates(update, [{ id: "post_1" }]);
    const inserts = captureInserts(insert);
    makeBatch(batch);

    const result = await applyPublishOutcome(systemCtx(), {
      postId: "post_1",
      action: "publish_fail",
      publishResult: {
        ...PUBLISH_RESULT,
        event: "post.failed",
        platforms: [
          { platform: "instagram", status: "failed", error: "Rate limit" },
        ],
      },
      platformOutcomes: [
        { socialAccountId: "acc_1", status: "failed", error: "Rate limit" },
      ],
    });
    expect(result).toEqual({ applied: true, status: "FAILED" });
    const postUpdate = updates.find((u) => type(u.set).status !== undefined)!;
    const platformUpdate = updates.find(
      (u) => type(u.set).publishStatus !== undefined,
    )!;
    expect(type(postUpdate.set).status).toBe("FAILED");
    expect(type(platformUpdate.set).publishError).toBe("Rate limit");
    expect(type(platformUpdate.set).publishedAt).toBeNull();
    // The sibling gate binds the NEXT status here too, never the read status
    // (B1 — symmetric with the publish_succeed case above).
    const platformWhere = renderedSql(platformUpdate.where!);
    expect(platformWhere.params).toContain("FAILED");
    expect(platformWhere.params).not.toContain("SCHEDULED");
    expect(
      inserts.some((c) => type(c.values).action === "post.publish_failed"),
    ).toBe(true);
  });

  it("rejects an already-terminal post (TransitionError) before any write — out-of-order webhook", async () => {
    makeSelectChain(select, [{ ...POST_ROW, status: "PUBLISHED" }]);
    captureUpdates(update, [{ id: "post_1" }]);
    makeBatch(batch);
    await expect(
      applyPublishOutcome(systemCtx(), {
        postId: "post_1",
        action: "publish_fail",
        publishResult: PUBLISH_RESULT,
        platformOutcomes: [],
      }),
    ).rejects.toMatchObject({ code: "TRANSITION" });
    expect(update).not.toHaveBeenCalled();
  });

  it("returns applied:false (no throw) when the status CAS matches 0 rows — replayed/raced delivery", async () => {
    makeSelectChain(select, [{ ...POST_ROW, status: "SCHEDULED" }]);
    captureUpdates(update, []); // raced out of SCHEDULED between read and commit
    captureInserts(insert);
    makeBatch(batch);
    const result = await applyPublishOutcome(systemCtx(), {
      postId: "post_1",
      action: "publish_succeed",
      publishResult: PUBLISH_RESULT,
      platformOutcomes: [{ socialAccountId: "acc_1", status: "published" }],
    });
    expect(result).toEqual({ applied: false, status: "PUBLISHED" });
  });

  it("404s a cross-org / nonexistent post before any write", async () => {
    makeSelectChain(select, []);
    makeBatch(batch);
    await expect(
      applyPublishOutcome(systemCtx(), {
        postId: "post_x",
        action: "publish_succeed",
        publishResult: PUBLISH_RESULT,
        platformOutcomes: [],
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(update).not.toHaveBeenCalled();
  });
});

describe("revertSchedule — SCHEDULED → APPROVED, clears schedule + platforms (F1)", () => {
  it("clears the schedule columns, deletes post_platforms (org-scoped), audits", async () => {
    makeSelectChain(select, [{ ...POST_ROW, status: "SCHEDULED" }]);
    const upd = captureUpdate(update, [{ id: "post_1" }]);
    const delCall = captureDelete(del);
    const inserts = captureInserts(insert);
    makeBatch(batch);

    const result = await revertSchedule(systemCtx(), {
      postId: "post_1",
      auditAction: "post.unschedule",
    });
    expect(result).toEqual({ id: "post_1", status: "APPROVED" });
    expect(type(upd.set).status).toBe("APPROVED");
    expect(type(upd.set).scheduledFor).toBe(null);
    expect(type(upd.set).scheduledTz).toBe(null);
    expect(type(upd.set).zernioPostId).toBe(null);
    // The post_platforms delete is org-scoped (tenancy on the delete, §6).
    const delWhere = renderedSql(delCall.where!);
    expect(delWhere.sql).toContain("org_id");
    expect(delWhere.params).toContain("org_1");
    expect(
      inserts.some((c) => type(c.values).action === "post.unschedule"),
    ).toBe(true);
  });

  it("404s when the CAS finds no SCHEDULED row (already reverted)", async () => {
    makeSelectChain(select, [{ ...POST_ROW, status: "SCHEDULED" }]);
    captureUpdate(update, []); // 0-row CAS
    captureDelete(del);
    captureInserts(insert);
    makeBatch(batch);
    await expect(
      revertSchedule(systemCtx(), { postId: "post_1" }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("guards the CAS on expectedZernioPostId (unschedule generation guard, M1)", async () => {
    makeSelectChain(select, [{ ...POST_ROW, status: "SCHEDULED" }]);
    const upd = captureUpdate(update, [{ id: "post_1" }]);
    captureDelete(del);
    captureInserts(insert);
    makeBatch(batch);
    await revertSchedule(systemCtx(), {
      postId: "post_1",
      auditAction: "post.unschedule",
      expectedZernioPostId: "zp_1",
    });
    // The update only matches when the post STILL points at the deleted id — a
    // redelivery racing a reschedule (new id) can't clear the newer live post.
    const wrote = renderedSql(upd.where!);
    expect(wrote.params).toContain("zp_1");
  });

  it("rejects reverting a non-SCHEDULED post (TransitionError)", async () => {
    makeSelectChain(select, [{ ...POST_ROW, status: "APPROVED" }]);
    captureUpdate(update, [{ id: "post_1" }]);
    captureDelete(del);
    makeBatch(batch);
    await expect(
      revertSchedule(systemCtx(), { postId: "post_1" }),
    ).rejects.toMatchObject({ code: "TRANSITION" });
    expect(update).not.toHaveBeenCalled();
  });
});

describe("listPostsForBrand — org + brand scoped reader (F1)", () => {
  it("filters on org_id + brand_id and by the requested status set", async () => {
    const chain = makeSelectChain(select, []);
    await listPostsForBrand(adminCtx, "brand_1", {
      statuses: ["APPROVED", "SCHEDULED"],
    });
    const { sql, params } = renderedWhere(chain);
    expect(sql).toContain("org_id");
    expect(params).toContain("org_1");
    expect(params).toContain("brand_1");
    // The status set is applied as an inArray predicate.
    expect(params).toContain("APPROVED");
    expect(params).toContain("SCHEDULED");
  });

  it("excludes ARCHIVED when no status filter is given", async () => {
    const chain = makeSelectChain(select, []);
    await listPostsForBrand(adminCtx, "brand_1");
    const { sql } = renderedWhere(chain);
    expect(sql).toContain("<> 'ARCHIVED'");
  });

  it("refuses a creator on an unassigned brand (assertBrandAccess → 404)", async () => {
    await expect(
      listPostsForBrand(memberCtx(), "brand_2"),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("listPostPlatformTargets — org-scoped join for the publish job (F1)", () => {
  it("scopes on org_id and joins social_accounts org-scoped", async () => {
    const chain = makeSelectChain(select, []);
    await listPostPlatformTargets(systemCtx(), "post_1");
    const { sql, params } = renderedWhere(chain);
    expect(sql).toContain("org_id");
    expect(params).toContain("org_1");
    // The account join itself is org-scoped (tenancy on the join, not just outer).
    const joinCond = renderedSql(chain.innerJoin.mock.calls[0]![1] as SQL);
    expect(joinCond.sql).toContain("org_id");
    expect(joinCond.params).toContain("org_1");
  });
});

describe("listPostsForCalendar — cross-brand scheduled reader (F2)", () => {
  const range = {
    rangeStartUtc: new Date("2026-07-01T00:00:00.000Z"),
    rangeEndUtc: new Date("2026-08-15T00:00:00.000Z"),
  };

  it("scopes to org_id + the brand allowlist + the UTC range + calendar statuses", async () => {
    const chain = makeSelectChain(select, []);
    await listPostsForCalendar(adminCtx, { brandIds: ["brand_1"], ...range });
    const { sql, params } = renderedWhere(chain);
    expect(sql).toContain("org_id");
    expect(params).toContain("org_1");
    expect(params).toContain("brand_1");
    expect(params).not.toContain("brand_2");
    // Range predicates + the scheduled_for NOT NULL guard are structural.
    // (The driver maps Date params — compare on ISO text.)
    expect(sql).toContain("is not null");
    const paramStrings = params.map((p) =>
      p instanceof Date ? p.toISOString() : String(p),
    );
    expect(paramStrings).toContain(range.rangeStartUtc.toISOString());
    expect(paramStrings).toContain(range.rangeEndUtc.toISOString());
    // All four calendar statuses by default; never DRAFT/IN_REVIEW.
    for (const s of ["SCHEDULED", "PUBLISHING", "PUBLISHED", "FAILED"]) {
      expect(params).toContain(s);
    }
    expect(params).not.toContain("DRAFT");
  });

  it("an empty allowlist yields no rows, still org-scoped", async () => {
    const chain = makeSelectChain(select, []);
    const result = await listPostsForCalendar(adminCtx, {
      brandIds: [],
      ...range,
    });
    expect(result).toEqual([]);
    expect(renderedWhere(chain).sql).toContain("org_id");
  });

  it("a smuggled non-calendar status is dropped, never widening the read", async () => {
    const chain = makeSelectChain(select, []);
    await listPostsForCalendar(adminCtx, {
      brandIds: ["brand_1"],
      ...range,
      statuses: ["DRAFT" as never, "SCHEDULED"],
    });
    const { params } = renderedWhere(chain);
    expect(params).toContain("SCHEDULED");
    expect(params).not.toContain("DRAFT");
  });

  it("the brand join is org-scoped (no cross-org brand-name/tz leak)", async () => {
    const chain = makeSelectChain(select, []);
    await listPostsForCalendar(adminCtx, { brandIds: ["brand_1"], ...range });
    const joinCond = renderedSql(chain.innerJoin.mock.calls[0]![1] as SQL);
    expect(joinCond.sql).toContain("org_id");
    expect(joinCond.params).toContain("org_1");
  });

  it("creator defense-in-depth: brandScope renders the creator's assignments", async () => {
    const chain = makeSelectChain(select, []);
    // creatorCtx is assigned brand_1 only; a stale brand_2 in the allowlist
    // must ALSO be constrained by the brandScope predicate.
    await listPostsForCalendar(memberCtx(), {
      brandIds: ["brand_1", "brand_2"],
      ...range,
    });
    const { sql } = renderedWhere(chain);
    // Two brand_id predicates: the allowlist AND the ctx brandScope backstop.
    expect(sql.match(/brand_id/g)!.length).toBeGreaterThanOrEqual(2);
  });

  it("rejects an inverted or oversized range before any query", async () => {
    await expect(
      listPostsForCalendar(adminCtx, {
        brandIds: ["brand_1"],
        rangeStartUtc: new Date("2026-08-01T00:00:00.000Z"),
        rangeEndUtc: new Date("2026-07-01T00:00:00.000Z"),
      }),
    ).rejects.toBeInstanceOf(RangeError);
    await expect(
      listPostsForCalendar(adminCtx, {
        brandIds: ["brand_1"],
        rangeStartUtc: new Date("2026-01-01T00:00:00.000Z"),
        rangeEndUtc: new Date("2026-12-01T00:00:00.000Z"),
      }),
    ).rejects.toBeInstanceOf(RangeError);
    expect(select).not.toHaveBeenCalled();
  });

  it("the platform filter keeps only posts targeting that platform", async () => {
    const calRow = (id: string, platform: "instagram" | "facebook") => ({
      id,
      brandId: "brand_1",
      brandName: "Brand One",
      brandTimezone: "UTC",
      status: "SCHEDULED",
      scheduledFor: new Date("2026-07-10T09:00:00.000Z"),
      scheduledTz: "UTC",
      content: {
        targets: [platform],
        variants: { [platform]: { caption: "c" } },
      },
    });
    makeSelectChain(select, [
      calRow("p_ig", "instagram"),
      calRow("p_fb", "facebook"),
    ]);
    const result = await listPostsForCalendar(adminCtx, {
      brandIds: ["brand_1"],
      ...range,
      platform: "facebook",
    });
    expect(result.map((r) => r.id)).toEqual(["p_fb"]);
  });
});

describe("reschedulePost — SCHEDULED self-edge, moves the instant (F2)", () => {
  const SCHEDULED_ROW = {
    ...POST_ROW,
    status: "SCHEDULED",
    scheduledFor: new Date("2026-08-01T16:00:00.000Z"),
    scheduledTz: "America/Los_Angeles",
  };

  it("CAS-updates org-scoped on SCHEDULED, audits post.reschedule with from/to", async () => {
    makeSelectChain(select, [SCHEDULED_ROW]);
    const upd = captureUpdate(update, [{ id: "post_1" }]);
    const inserts = captureInserts(insert);
    makeBatch(batch);

    const to = new Date("2026-08-03T14:00:00.000Z");
    const result = await reschedulePost(adminCtx, {
      postId: "post_1",
      scheduledForUtc: to,
      tz: "America/Los_Angeles",
    });
    expect(result).toEqual({ id: "post_1", status: "SCHEDULED" });

    const wrote = renderedSql(upd.where!);
    expect(wrote.sql).toContain("org_id");
    expect(wrote.params).toContain("org_1");
    // CAS on SCHEDULED: a post that left SCHEDULED can't be restamped.
    expect(wrote.params).toContain("SCHEDULED");
    expect(type(upd.set).scheduledFor).toBe(to);
    expect(type(upd.set).scheduledTz).toBe("America/Los_Angeles");
    // Only the instant moves — never the status or the Zernio id.
    expect(type(upd.set).status).toBeUndefined();
    expect(type(upd.set).zernioPostId).toBeUndefined();

    const audit = inserts.find(
      (c) => type(c.values).action === "post.reschedule",
    );
    expect(type(audit!.values).orgId).toBe("org_1");
    const metadata = type(audit!.values).metadata as Record<string, unknown>;
    expect(metadata.from).toBe("2026-08-01T16:00:00.000Z");
    expect(metadata.to).toBe("2026-08-03T14:00:00.000Z");
  });

  it("post_platforms rows are untouched (no insert/delete besides the audit)", async () => {
    makeSelectChain(select, [SCHEDULED_ROW]);
    captureUpdate(update, [{ id: "post_1" }]);
    const inserts = captureInserts(insert);
    makeBatch(batch);
    await reschedulePost(adminCtx, {
      postId: "post_1",
      scheduledForUtc: new Date("2026-08-03T14:00:00.000Z"),
      tz: "UTC",
    });
    expect(del).not.toHaveBeenCalled();
    // The only insert in the batch is the audit row.
    expect(inserts).toHaveLength(1);
    expect(type(inserts[0]!.values).action).toBe("post.reschedule");
  });

  it("rejects rescheduling a non-SCHEDULED post (TransitionError), no write", async () => {
    makeSelectChain(select, [{ ...POST_ROW, status: "APPROVED" }]);
    captureUpdate(update, [{ id: "post_1" }]);
    makeBatch(batch);
    await expect(
      reschedulePost(adminCtx, {
        postId: "post_1",
        scheduledForUtc: new Date(),
        tz: "UTC",
      }),
    ).rejects.toMatchObject({ code: "TRANSITION" });
    expect(update).not.toHaveBeenCalled();
  });

  it("404s a cross-org / nonexistent post before any write", async () => {
    makeSelectChain(select, []);
    makeBatch(batch);
    await expect(
      reschedulePost(adminCtx, {
        postId: "post_x",
        scheduledForUtc: new Date(),
        tz: "UTC",
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(update).not.toHaveBeenCalled();
  });

  it("throws TransitionError when the CAS matches 0 rows (raced unschedule)", async () => {
    makeSelectChain(select, [SCHEDULED_ROW]);
    captureUpdate(update, []); // left SCHEDULED between read and commit
    captureInserts(insert);
    makeBatch(batch);
    await expect(
      reschedulePost(adminCtx, {
        postId: "post_1",
        scheduledForUtc: new Date("2026-08-03T14:00:00.000Z"),
        tz: "UTC",
      }),
    ).rejects.toMatchObject({ code: "TRANSITION" });
  });

  it("creator on an unassigned brand is refused before any write", async () => {
    makeSelectChain(select, [{ ...SCHEDULED_ROW, brandId: "brand_2" }]);
    captureUpdate(update, [{ id: "post_1" }]);
    makeBatch(batch);
    await expect(
      reschedulePost(memberCtx(), {
        postId: "post_1",
        scheduledForUtc: new Date(),
        tz: "UTC",
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(update).not.toHaveBeenCalled();
  });
});

describe("getPostForSchedule — scoped fetch (F1)", () => {
  it("filters on org_id + post id and 404s a cross-org post", async () => {
    const chain = makeSelectChain(select, [
      {
        ...POST_ROW,
        status: "APPROVED",
        scheduledFor: null,
        scheduledTz: null,
        zernioPostId: null,
        content: null,
      },
    ]);
    await getPostForSchedule(adminCtx, "post_1");
    const { sql, params } = renderedWhere(chain);
    expect(sql).toContain("org_id");
    expect(params).toContain("org_1");

    makeSelectChain(select, []);
    await expect(getPostForSchedule(adminCtx, "post_x")).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});
