import { describe, expect, it } from "vitest";
import { ForbiddenError } from "@/server/domain/errors";
import {
  assertCanApprove,
  canTransition,
  POST_STATUSES,
  type PostAction,
  type PostStatus,
  transition,
  TransitionError,
} from "@/server/domain/post-state";

/**
 * E1 post-state machine (§5) — pure, no DB / no I/O (the DB writes live in
 * dal/posts.ts, proven separately in tests/authz/posts-dal.test.ts). Exhaustive
 * transition coverage per AGENTS.md §11: every legal edge, the approve fork on
 * the brand's client-approval toggle, and that every other (status, action)
 * pair is rejected with a TransitionError.
 */

describe("transition — internal-stage edges (§5)", () => {
  it("DRAFT → submit → IN_REVIEW", () => {
    expect(transition("DRAFT", "submit")).toBe("IN_REVIEW");
  });

  it("IN_REVIEW → request_changes → CHANGES_REQUESTED", () => {
    expect(transition("IN_REVIEW", "request_changes")).toBe(
      "CHANGES_REQUESTED",
    );
  });

  it("CHANGES_REQUESTED → edit → DRAFT (address feedback)", () => {
    expect(transition("CHANGES_REQUESTED", "edit")).toBe("DRAFT");
  });

  it("DRAFT → edit → DRAFT (a plain draft save stays DRAFT)", () => {
    expect(transition("DRAFT", "edit")).toBe("DRAFT");
  });

  it("edits after review/approval revert to DRAFT (§5)", () => {
    // Any content edit after internal approval reverts to DRAFT.
    expect(transition("IN_REVIEW", "edit")).toBe("DRAFT");
    expect(transition("APPROVED", "edit")).toBe("DRAFT");
    expect(transition("CLIENT_REVIEW", "edit")).toBe("DRAFT");
  });
});

describe("transition — the approve fork on requiresClientApproval (§5/D2)", () => {
  it("IN_REVIEW → approve → APPROVED when the brand toggle is off", () => {
    expect(
      transition("IN_REVIEW", "approve", { requiresClientApproval: false }),
    ).toBe("APPROVED");
  });

  it("IN_REVIEW → approve → CLIENT_REVIEW when the brand toggle is on", () => {
    expect(
      transition("IN_REVIEW", "approve", { requiresClientApproval: true }),
    ).toBe("CLIENT_REVIEW");
  });

  it("defaults to the no-client-approval branch when opts is omitted", () => {
    expect(transition("IN_REVIEW", "approve")).toBe("APPROVED");
  });

  it("approve is only legal from IN_REVIEW", () => {
    for (const status of POST_STATUSES) {
      if (status === "IN_REVIEW") continue;
      expect(() => transition(status, "approve")).toThrow(TransitionError);
    }
  });
});

describe("transition — client-stage edges (defined now, driven by E4)", () => {
  it("CLIENT_REVIEW → client_approve → APPROVED", () => {
    expect(transition("CLIENT_REVIEW", "client_approve")).toBe("APPROVED");
  });

  it("CLIENT_REVIEW → client_request_changes → CHANGES_REQUESTED", () => {
    expect(transition("CLIENT_REVIEW", "client_request_changes")).toBe(
      "CHANGES_REQUESTED",
    );
  });

  it("client-stage actions are illegal outside CLIENT_REVIEW", () => {
    for (const status of POST_STATUSES) {
      if (status === "CLIENT_REVIEW") continue;
      expect(() => transition(status, "client_approve")).toThrow(
        TransitionError,
      );
      expect(() => transition(status, "client_request_changes")).toThrow(
        TransitionError,
      );
    }
  });
});

describe("transition — Epic F scheduling edges (F1)", () => {
  it("APPROVED → schedule → SCHEDULED", () => {
    expect(transition("APPROVED", "schedule")).toBe("SCHEDULED");
  });

  it("SCHEDULED → unschedule → APPROVED", () => {
    expect(transition("SCHEDULED", "unschedule")).toBe("APPROVED");
  });

  it("schedule is only legal from APPROVED", () => {
    for (const status of POST_STATUSES) {
      if (status === "APPROVED") continue;
      expect(() => transition(status, "schedule")).toThrow(TransitionError);
    }
  });

  it("unschedule is only legal from SCHEDULED", () => {
    for (const status of POST_STATUSES) {
      if (status === "SCHEDULED") continue;
      expect(() => transition(status, "unschedule")).toThrow(TransitionError);
    }
  });

  it("SCHEDULED → reschedule → SCHEDULED (F2 drag: the instant moves, the status doesn't)", () => {
    expect(transition("SCHEDULED", "reschedule")).toBe("SCHEDULED");
  });

  it("reschedule is only legal from SCHEDULED", () => {
    for (const status of POST_STATUSES) {
      if (status === "SCHEDULED") continue;
      expect(() => transition(status, "reschedule")).toThrow(TransitionError);
    }
  });

  it("canTransition mirrors the reschedule edge", () => {
    for (const status of POST_STATUSES) {
      expect(canTransition(status, "reschedule")).toBe(status === "SCHEDULED");
    }
  });

  it("PUBLISHING/PUBLISHED/FAILED are never produced by a USER action (webhook-only)", () => {
    // F3 adds `publish_succeed`/`publish_fail`, but those are reserved for the
    // webhook processor + reconciliation sweep (§5) — no user-driven action in
    // this machine may yield a publish-lifecycle status.
    const userActions: PostAction[] = [
      "submit",
      "approve",
      "request_changes",
      "edit",
      "archive",
      "schedule",
      "unschedule",
      "reschedule",
      "client_approve",
      "client_request_changes",
    ];
    for (const status of POST_STATUSES) {
      for (const action of userActions) {
        if (!canTransition(status, action)) continue;
        const next = transition(status, action, {
          requiresClientApproval: true,
        });
        expect(["PUBLISHING", "PUBLISHED", "FAILED"]).not.toContain(next);
      }
    }
  });
});

describe("transition — Epic F publish-outcome edges (F3, webhook-processor-owned)", () => {
  it("SCHEDULED → publish_succeed → PUBLISHED (Zernio has no 'publishing' event — the webhook jumps straight from SCHEDULED)", () => {
    expect(transition("SCHEDULED", "publish_succeed")).toBe("PUBLISHED");
  });

  it("SCHEDULED → publish_fail → FAILED", () => {
    expect(transition("SCHEDULED", "publish_fail")).toBe("FAILED");
  });

  it("PUBLISHING → publish_succeed → PUBLISHED (F4 sweep sets PUBLISHING; the webhook still lands)", () => {
    expect(transition("PUBLISHING", "publish_succeed")).toBe("PUBLISHED");
  });

  it("PUBLISHING → publish_fail → FAILED", () => {
    expect(transition("PUBLISHING", "publish_fail")).toBe("FAILED");
  });

  it("publish outcomes are only legal from SCHEDULED/PUBLISHING — terminal states reject them (out-of-order/replayed webhooks become recorded no-ops)", () => {
    for (const status of POST_STATUSES) {
      if (status === "SCHEDULED" || status === "PUBLISHING") continue;
      expect(() => transition(status, "publish_succeed")).toThrow(
        TransitionError,
      );
      expect(() => transition(status, "publish_fail")).toThrow(TransitionError);
    }
  });

  it("a stale publish_fail after PUBLISHED (and vice versa) is rejected — terminal statuses never regress", () => {
    expect(() => transition("PUBLISHED", "publish_fail")).toThrow(
      TransitionError,
    );
    expect(() => transition("FAILED", "publish_succeed")).toThrow(
      TransitionError,
    );
  });

  it("FAILED has no self-service exit here — retry → SCHEDULED is F5's edge", () => {
    for (const action of [
      "publish_succeed",
      "publish_fail",
      "schedule",
      "reschedule",
      "edit",
    ] satisfies PostAction[]) {
      expect(() => transition("FAILED", action)).toThrow(TransitionError);
    }
  });

  it("canTransition mirrors the publish edges", () => {
    for (const status of POST_STATUSES) {
      const legal = status === "SCHEDULED" || status === "PUBLISHING";
      expect(canTransition(status, "publish_succeed")).toBe(legal);
      expect(canTransition(status, "publish_fail")).toBe(legal);
    }
  });
});

describe("transition — archive (§5: any live state → ARCHIVED)", () => {
  it("archives from every state except ARCHIVED", () => {
    for (const status of POST_STATUSES) {
      if (status === "ARCHIVED") {
        expect(() => transition(status, "archive")).toThrow(TransitionError);
      } else {
        expect(transition(status, "archive")).toBe("ARCHIVED");
      }
    }
  });
});

describe("transition — illegal edges are rejected", () => {
  it("cannot submit anything but a DRAFT", () => {
    for (const status of POST_STATUSES) {
      if (status === "DRAFT") continue;
      expect(() => transition(status, "submit")).toThrow(TransitionError);
    }
  });

  it("cannot request_changes outside IN_REVIEW (internal stage)", () => {
    for (const status of POST_STATUSES) {
      if (status === "IN_REVIEW") continue;
      expect(() => transition(status, "request_changes")).toThrow(
        TransitionError,
      );
    }
  });

  it("cannot edit terminal / publishing states (Epic F unschedules first)", () => {
    for (const status of [
      "SCHEDULED",
      "PUBLISHING",
      "PUBLISHED",
      "FAILED",
      "ARCHIVED",
    ] satisfies PostStatus[]) {
      expect(() => transition(status, "edit")).toThrow(TransitionError);
    }
  });

  it("the thrown error carries the TRANSITION code (ADR-013)", () => {
    try {
      transition("PUBLISHED", "submit");
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(TransitionError);
      expect((error as TransitionError).code).toBe("TRANSITION");
    }
  });
});

describe("canTransition — the non-throwing UI predicate", () => {
  it("mirrors transition without throwing", () => {
    expect(canTransition("DRAFT", "submit")).toBe(true);
    expect(canTransition("PUBLISHED", "submit")).toBe(false);
    expect(
      canTransition("IN_REVIEW", "approve", { requiresClientApproval: true }),
    ).toBe(true);
  });

  it("covers every (status, action) pair without throwing", () => {
    const actions: PostAction[] = [
      "submit",
      "approve",
      "request_changes",
      "edit",
      "archive",
      "schedule",
      "unschedule",
      "reschedule",
      "publish_succeed",
      "publish_fail",
      "client_approve",
      "client_request_changes",
    ];
    for (const status of POST_STATUSES) {
      for (const action of actions) {
        expect(typeof canTransition(status, action)).toBe("boolean");
      }
    }
  });
});

describe("assertCanApprove — self-approval rule (§5, org setting default off)", () => {
  it("allows approving another member's post regardless of the setting", () => {
    expect(() =>
      assertCanApprove({ isOwnPost: false, allowSelfApproval: false }),
    ).not.toThrow();
    expect(() =>
      assertCanApprove({ isOwnPost: false, allowSelfApproval: true }),
    ).not.toThrow();
  });

  it("blocks approving your own post when self-approval is off", () => {
    expect(() =>
      assertCanApprove({ isOwnPost: true, allowSelfApproval: false }),
    ).toThrow(ForbiddenError);
  });

  it("allows approving your own post when the org enables self-approval", () => {
    expect(() =>
      assertCanApprove({ isOwnPost: true, allowSelfApproval: true }),
    ).not.toThrow();
  });
});
