import "server-only";
import type { Role } from "@/lib/auth/roles";

/**
 * AGENTS.md §6: the tenancy context every DAL function takes as its FIRST
 * argument — org scoping isn't optional because the ctx isn't. Constructed
 * ONLY in src/server/auth/context.ts (getAuthCtx / getSystemCtx); nothing
 * else builds one by hand, and orgId never comes from client input.
 *
 * AuthCtx is a union discriminated by `role` (a deliberate refinement of the
 * AGENTS.md §6 snippet, flagged in the A5 PR notes): 'system' stays out of
 * the user-facing Role type (permissions.ts, UI role lists), and code that
 * must never run as a background job can require MemberCtx at the type level.
 *
 * Portal tokens never produce an AuthCtx: they get the narrower PortalCtx
 * (token id, capability, scoped post/brand ids) with dedicated DAL methods in
 * src/server/dal/portal.ts (E4, AGENTS.md §6.5). Do NOT widen this union for
 * portals — PortalCtx below is a separate type so an org-scoped DAL method can
 * never be handed a portal context by mistake (the compiler rejects it).
 */
export type MemberCtx = {
  /** From session.activeOrganizationId — never from client input. */
  orgId: string;
  memberId: string;
  role: Role;
  /**
   * Resolved brand access: creators get their brand_members rows (B5);
   * owner/admin/approver always "all".
   */
  brandIds: string[] | "all";
};

/**
 * Background jobs (AGENTS.md §6.7): explicit org, full brand access,
 * audited as actor_type 'system'.
 */
export type SystemCtx = {
  orgId: string;
  role: "system";
  brandIds: "all";
  /** Inngest function name, e.g. 'generation/image.requested' — becomes audit_log.actor_id. */
  jobName: string;
};

export type AuthCtx = MemberCtx | SystemCtx;

/**
 * Client-portal tenancy context (E4, AGENTS.md §6.5 / ADR-008). Built ONLY from
 * a valid portal token in src/server/auth/portal-context.ts (getPortalCtx) —
 * never from a session, never from client input. Deliberately NOT part of the
 * AuthCtx union: the portal is a narrow, unauthenticated external surface, so
 * its context grants nothing beyond the token's own scope.
 *
 * `postIds` is the exact set of posts the token may act on (its scope); a
 * portal DAL method must intersect any requested post id with this set — the
 * token can never reach a post outside it, even within its own brand/org.
 */
export type PortalCtx = {
  /** The token's org (resolved from the token row, not client input). */
  orgId: string;
  /** The single brand the token is scoped to (portal_tokens.brand_id). */
  brandId: string;
  /** portal_tokens.id — the audit actor (actor_type 'portal_token'). */
  tokenId: string;
  /** What the token may do (portal_tokens.capability). */
  capability: "approve" | "report";
  /** The posts this 'approve' token is scoped to (scope.postIds); empty for 'report'. */
  postIds: string[];
};
