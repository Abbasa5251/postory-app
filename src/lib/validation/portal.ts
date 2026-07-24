import * as z from "zod";

/**
 * Client-portal input schemas (E4). Canonical zod home per AGENTS.md §4. These
 * are the ONLY inputs an external, unauthenticated client sends — validated at
 * the portal-action boundary (withPortalAction) before the raw token is even
 * resolved. Everything the client sends is hostile: the token is re-hashed +
 * matched server-side, and the post id is re-scoped against the token's own
 * `postIds` in the DAL (§7).
 */

/**
 * The `portal_tokens.scope` jsonb for an `approve`-capability token (E4): the
 * exact set of post ids the token may act on (one per token, per the E4 founder
 * decision, but modeled as a set so a future "all pending for this brand" token
 * is a data change, not a schema one). The `report` capability (G4) will add
 * its own brand+month scope shape here.
 */
export const approveScopeSchema = z.object({
  postIds: z.array(z.uuid()).min(1),
});
export type ApproveScope = z.infer<typeof approveScopeSchema>;

/** The raw magic-link token as it arrives from the URL — opaque base64url. */
const portalTokenSchema = z.string().min(1, "Missing access token.");

/** Client approves a scoped post. The token proves who; the post id is re-scoped. */
export const clientApproveSchema = z.object({
  token: portalTokenSchema,
  postId: z.uuid("Post id is required."),
});
export type ClientApproveInput = z.infer<typeof clientApproveSchema>;

/** Client requests changes; the note is required — it's the feedback to the agency. */
export const clientRequestChangesSchema = z.object({
  token: portalTokenSchema,
  postId: z.uuid("Post id is required."),
  note: z
    .string()
    .trim()
    .min(1, "Add a note so the team knows what to change.")
    .max(2000),
});
export type ClientRequestChangesInput = z.infer<
  typeof clientRequestChangesSchema
>;

/**
 * Agency-side management of a post's client link (E4): resend re-issues + emails
 * a fresh token (invalidating the old), revoke kills the active token. Gated by
 * post:approve (session action), so these carry only the post id.
 */
export const resendClientLinkSchema = z.object({
  postId: z.uuid("Post id is required."),
});
export type ResendClientLinkInput = z.infer<typeof resendClientLinkSchema>;

export const revokeClientLinkSchema = z.object({
  postId: z.uuid("Post id is required."),
});
export type RevokeClientLinkInput = z.infer<typeof revokeClientLinkSchema>;
