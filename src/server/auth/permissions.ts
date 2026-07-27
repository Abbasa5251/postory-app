// NOTE: no `import 'server-only'` here — this module is loaded by the
// better-auth CLI (`npx auth generate`) for schema generation, which rejects
// configs whose import graph contains 'server-only'. This file is pure data
// (no I/O, no secrets) and is never imported from client code.
import { APIError } from "better-auth/api";
import { createAccessControl } from "better-auth/plugins/access";
import {
  defaultStatements,
  adminAc,
  ownerAc,
} from "better-auth/plugins/organization/access";
import type { Role } from "@/lib/auth/roles";

/**
 * Single source of role truth (AGENTS.md §4/§7). Every permission the app
 * checks server-side is declared here; roles are wired into the better-auth
 * organization plugin in `src/server/auth/auth.ts`.
 *
 * Resources mirror the §7 authorization matrix. Actions are the coarse
 * capabilities the matrix names; finer rules (approver may not approve own
 * post, creator limited to assigned brands) are domain rules enforced in
 * `src/server/domain/` and the DAL, not access-control statements.
 */
export const statement = {
  // organization/member/invitation/team statements used by the plugin's own
  // endpoints (invite, remove member, update org, ...).
  ...defaultStatements,
  // §7 "brand: create/edit/delete" (owner/admin) + read for approver visibility
  // + "assign" (B5): manage which members can access a brand (owner/admin).
  brand: ["create", "update", "delete", "read", "assign"],
  // §7 "account: connect/disconnect" (owner/admin/approver)
  account: ["connect", "disconnect"],
  // §7 post rows — create ⊃ edit/submit · approve ⊃ request-changes (internal) · schedule ⊃ unschedule/retry
  post: ["create", "approve", "schedule"],
  // §7 "AI: generate (spends credits)"
  ai: ["generate"],
  // §7 "analytics: view"
  analytics: ["view"],
  // F3: manage one's OWN notification preferences (email toggles). Granted to
  // every role — ownership is structural, not permission-based: the prefs DAL
  // always writes ctx.memberId, so this can never touch another member's row.
  notifications: ["manage"],
} as const;

export const ac = createAccessControl(statement);

/**
 * Every `"resource:action"` the app can gate on — the string form the §7 action
 * template passes to `authorize()`. Derived from `statement` so it always
 * tracks the single source of role truth (includes the plugin's own
 * organization/member/invitation/team/ac permissions).
 */
export type Permission = {
  [
    R in keyof typeof statement
  ]: `${R & string}:${(typeof statement)[R][number] & string}`;
}[keyof typeof statement];

// owner / admin: identical app-level grants (§7 matrix rows match); they
// differ only in the plugin's built-in org statements (ownerAc can delete the
// org / transfer ownership).
const fullAppAccess = {
  brand: ["create", "update", "delete", "read", "assign"],
  account: ["connect", "disconnect"],
  post: ["create", "approve", "schedule"],
  ai: ["generate"],
  analytics: ["view"],
  notifications: ["manage"],
} as const;

export const owner = ac.newRole({
  ...ownerAc.statements,
  ...fullAppAccess,
});

export const admin = ac.newRole({
  ...adminAc.statements,
  ...fullAppAccess,
});

// approver: all brands in the org; reviews/approves/schedules; may manage
// social account connections; no org/brand/member administration.
export const approver = ac.newRole({
  brand: ["read"],
  account: ["connect", "disconnect"],
  post: ["create", "approve", "schedule"],
  ai: ["generate"],
  analytics: ["view"],
  notifications: ["manage"],
});

// creator: drafts + AI generation + analytics, scoped to assigned brands
// (brand scoping via brand_members lands in B5 — enforced in the DAL).
export const creator = ac.newRole({
  post: ["create"],
  ai: ["generate"],
  analytics: ["view"],
  notifications: ["manage"],
});

export const roles = {
  owner,
  admin,
  approver,
  creator,
} satisfies Record<Role, unknown>;

/**
 * Roles that hold `post:approve` — the internal reviewers (§7 matrix). Single
 * source for "who reviews": E3 emails these members when a post is submitted.
 * Derived by inspection of the role grants above (owner/admin/approver carry
 * post:approve; creator does not) — keep in sync if the matrix changes.
 */
export const REVIEWER_ROLES = ["owner", "admin", "approver"] as const;

/**
 * Does a raw better-auth `member.role` string grant review rights? Handles the
 * plugin's comma-joined multi-role strings ("member,approver"). Display/routing
 * only (who to notify) — never an authorization decision (those go through
 * `authorize()` on a real ctx).
 */
export function roleGrantsReview(role: string | null | undefined): boolean {
  const reviewer: readonly string[] = REVIEWER_ROLES;
  return (role ?? "")
    .split(",")
    .map((part) => part.trim())
    .some((part) => reviewer.includes(part));
}

/**
 * The org-administration roles (§7 matrix "org: billing, members, settings").
 * Single source for "who runs the org": F3 emails these members on publish
 * outcomes and account disconnects (per their own notification toggles).
 */
export const ORG_ADMIN_ROLES = ["owner", "admin"] as const;

/**
 * Does a raw better-auth `member.role` string grant org administration?
 * Comma-joined multi-role strings handled like `roleGrantsReview`. Display/
 * routing only (who to notify) — never an authorization decision.
 */
export function roleGrantsOrgAdmin(role: string | null | undefined): boolean {
  const admins: readonly string[] = ORG_ADMIN_ROLES;
  return (role ?? "")
    .split(",")
    .map((part) => part.trim())
    .some((part) => admins.includes(part));
}

/**
 * ADR-011/A4: reject any role string outside `roles`. better-auth's built-in
 * "member" passes the org plugin's own validation (it's in the default role
 * set) but maps to ZERO permissions here — an invite carrying it would create
 * a member who can do nothing. Wired into the organizationHooks in auth.ts
 * (invite create/accept, add member, update role). Handles the plugin's
 * comma-joined multi-role strings ("member,approver"). Empty input is a
 * no-op: presence validation is the plugin's job.
 */
export function assertAssignableRole(
  role: string | string[] | undefined | null,
): void {
  const parts = (Array.isArray(role) ? role : (role ?? "").split(","))
    .map((part) => part.trim())
    .filter(Boolean);
  for (const part of parts) {
    if (!Object.hasOwn(roles, part)) {
      throw new APIError("BAD_REQUEST", {
        message: `Role '${part}' is not assignable in this application.`,
      });
    }
  }
}

export type { Role };
