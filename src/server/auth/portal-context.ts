import "server-only";
import { approveScopeSchema } from "@/lib/validation/portal";
import { findPortalTokenByHash } from "@/server/dal/portal";
import type { PortalCtx } from "@/server/dal/types";
import { hashPortalToken } from "@/server/services/portal-token";

/**
 * Build a client-portal context from a raw magic-link token (E4, AGENTS.md
 * §6.5). The portal analog of getAuthCtx — but there is NO session: the token
 * itself is the credential. Hash the raw token, look up its row (the un-scoped
 * bootstrap read), and reject anything not currently valid. Returns a scoped
 * PortalCtx or null; the caller (route or withPortalAction) turns null into a
 * 404 / "invalid link", never revealing why (§7 — an expired, revoked, unknown,
 * or malformed token are indistinguishable to the client).
 *
 * orgId/brandId/scope come only from the resolved token row — never from client
 * input — so a valid token can act on exactly what it was issued for.
 */
export async function getPortalCtx(
  rawToken: string | undefined,
): Promise<PortalCtx | null> {
  const token = rawToken?.trim();
  if (!token) return null;

  const row = await findPortalTokenByHash(hashPortalToken(token));
  if (!row) return null;
  if (row.revokedAt) return null;
  if (row.expiresAt.getTime() <= Date.now()) return null;
  if (row.capability !== "approve" && row.capability !== "report") return null;

  // Scope shape is capability-specific. Only 'approve' carries postIds today;
  // 'report' (G4) will add its own brand+month scope + resolution here.
  let postIds: string[] = [];
  if (row.capability === "approve") {
    const parsed = approveScopeSchema.safeParse(row.scope);
    if (!parsed.success) return null;
    postIds = parsed.data.postIds;
  }

  return {
    orgId: row.orgId,
    brandId: row.brandId,
    tokenId: row.id,
    capability: row.capability,
    postIds,
  };
}
