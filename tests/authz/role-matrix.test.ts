import { describe, expect, it } from "vitest";
import { defaultStatements } from "better-auth/plugins/organization/access";
import { ROLE_LABELS, type Role } from "@/lib/auth/roles";
import { authorize } from "@/server/auth/authorize";
import { roles } from "@/server/auth/permissions";
import type { PortalCtx } from "@/server/dal/types";

/**
 * A8 — the exhaustive §7 role×permission matrix (release-blocking, ADR-002
 * tenant-isolation boundary). Every cell of the AGENTS.md §7 authorization
 * table is asserted here against the SPEC, so widening or narrowing a grant in
 * permissions.ts fails loudly in both directions.
 *
 * Scope of THIS file: the coarse role→permission statements (`authorize()`).
 * Finer domain rules the matrix names in prose — approver may not approve
 * their OWN post, creator limited to assigned brands — are NOT access-control
 * statements; they live in src/server/domain/ + the DAL and are covered by
 * dal-scoping.test.ts (and their feature PRs). See tests/authz/README.md.
 *
 * Portal tokens (§7) use a capability-scoped PortalCtx, NOT this role AC system
 * — see the "portal-token capabilities" block below + the behavioral tenancy
 * proof in tests/authz/portal-dal.test.ts and the capability gate in
 * tests/unit/server/with-portal-action.test.ts. The 'report' capability is G4.
 */

// authorize()'s request type (RoleAuthorizeRequest over the app statement).
// All four roles share it — each is ac.newRole() on the same access-control.
type AuthorizeRequest = Parameters<(typeof roles)["owner"]["authorize"]>[0];

/** Does `role` hold every one of `actions` on `resource`? */
function grants(role: Role, resource: string, actions: string[]): boolean {
  // A data-driven request loses literal-key typing; the resource/action come
  // from the matrix tables below, so the cast to the authorize request is safe.
  const request = { [resource]: actions } as AuthorizeRequest;
  return roles[role].authorize(request).success;
}

const ROLES = Object.keys(ROLE_LABELS) as Role[];

// ── §7 app-resource matrix ────────────────────────────────────────────────
// Every (resource, action) the app declares. Drives full coverage below.
type AppResource = "brand" | "account" | "post" | "ai" | "analytics";
const APP_ACTIONS: Record<AppResource, readonly string[]> = {
  brand: ["create", "update", "delete", "read", "assign"],
  account: ["connect", "disconnect"],
  post: ["create", "approve", "schedule"],
  ai: ["generate"],
  analytics: ["view"],
};

// Allowed grants transcribed BY HAND from the AGENTS.md §7 table (the spec —
// deliberately not derived from permissions.ts, which would be tautological).
// Anything absent here is expected-denied.
const EXPECTED: Record<
  Role,
  Partial<Record<AppResource, readonly string[]>>
> = {
  owner: {
    // B5: brand:assign — owner/admin staff creators onto brands.
    brand: ["create", "update", "delete", "read", "assign"],
    account: ["connect", "disconnect"],
    post: ["create", "approve", "schedule"],
    ai: ["generate"],
    analytics: ["view"],
  },
  admin: {
    brand: ["create", "update", "delete", "read", "assign"],
    account: ["connect", "disconnect"],
    post: ["create", "approve", "schedule"],
    ai: ["generate"],
    analytics: ["view"],
  },
  approver: {
    brand: ["read"], // reads brands; cannot create/update/delete/assign them
    account: ["connect", "disconnect"],
    post: ["create", "approve", "schedule"],
    ai: ["generate"],
    analytics: ["view"],
  },
  creator: {
    post: ["create"], // drafts only — no approve/schedule
    ai: ["generate"],
    analytics: ["view"],
    // no brand:read, no account:* — brand scoping via brand_members (B5)
  },
};

describe("§7 role × app-permission matrix (every cell)", () => {
  for (const role of ROLES) {
    for (const resource of Object.keys(APP_ACTIONS) as AppResource[]) {
      for (const action of APP_ACTIONS[resource]) {
        const allowed = EXPECTED[role][resource]?.includes(action) ?? false;
        it(`${role} ${allowed ? "MAY" : "may NOT"} ${resource}:${action}`, () => {
          expect(grants(role, resource, [action])).toBe(allowed);
        });
      }
    }
  }
});

// ── §7 org administration (billing / members / settings) ───────────────────
describe("§7 org administration — owner/admin only", () => {
  // approver + creator were created with ZERO org statements: they can touch
  // none of the plugin's org/member/invitation/team/ac actions.
  for (const role of ["approver", "creator"] as const) {
    for (const [resource, actions] of Object.entries(defaultStatements)) {
      for (const action of actions) {
        it(`${role} may NOT ${resource}:${action}`, () => {
          expect(grants(role, resource, [action])).toBe(false);
        });
      }
    }
  }

  // owner + admin can administer the org. Representative subset both hold.
  const ADMIN_GRANTS: Record<string, string[]> = {
    organization: ["update"],
    member: ["create"],
    invitation: ["create"],
  };
  for (const role of ["owner", "admin"] as const) {
    for (const [resource, actions] of Object.entries(ADMIN_GRANTS)) {
      it(`${role} MAY ${resource}:${actions.join(",")}`, () => {
        expect(grants(role, resource, actions)).toBe(true);
      });
    }
  }

  // organization:delete is owner-only (adminAc lacks it) — kept outside the
  // shared loop above, asserted both ways.
  it("owner MAY organization:delete", () => {
    expect(grants("owner", "organization", ["delete"])).toBe(true);
  });
  it("admin may NOT organization:delete", () => {
    expect(grants("admin", "organization", ["delete"])).toBe(false);
  });
});

// ── §7 portal-token capabilities (E4) ──────────────────────────────────────
// Portal tokens never produce an AuthCtx (they get the capability-scoped
// PortalCtx in dal/portal.ts). The behavioral proofs live in
// tests/authz/portal-dal.test.ts (token scope + client-stage attribution) and
// tests/unit/server/with-portal-action.test.ts (capability gate). Here we lock
// the STRUCTURAL guarantee this matrix is responsible for: a portal ctx grants
// only its capability and can never reach the internal role gate.
describe("portal-token capabilities (E4)", () => {
  const portalCtx: PortalCtx = {
    orgId: "org_1",
    brandId: "brand_1",
    tokenId: "tok_1",
    capability: "approve",
    postIds: ["post_1"],
  };

  it("a PortalCtx carries a capability, not a role", () => {
    expect(portalCtx.capability).toBe("approve");
    expect("role" in portalCtx).toBe(false);
  });

  it("cannot be passed to the internal role gate (compile-time, §6.5)", () => {
    // Never invoked — executing authorize() on a role-less portal ctx is
    // nonsense; the point is the type system rejects it, so no internal-role
    // action is reachable through a portal token.
    const rejectedAtCompileTime = () =>
      // @ts-expect-error PortalCtx is deliberately OUTSIDE the AuthCtx union (§6.5).
      authorize(portalCtx, "post:approve");
    expect(typeof rejectedAtCompileTime).toBe("function");
  });

  it.todo(
    "portal 'report' token authorizes analytics:view on scoped brand+month only (G4)",
  );
});
