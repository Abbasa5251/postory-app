import "server-only";
import { headers } from "next/headers";
import * as z from "zod";
import { getPortalCtx } from "@/server/auth/portal-context";
import type { PortalCtx } from "@/server/dal/types";
import { DomainError } from "@/server/domain/errors";
import { captureError, log } from "@/server/services/observability";
import { checkFixedWindow, clientIp } from "@/server/services/redis/rate-limit";
import type { ActionResult } from "./types";

const GENERIC_MESSAGE = "Something went wrong. Please try again.";
/** Portal token attempts per IP per window (§7 — stated in the E4 PR notes). */
const RATE_LIMIT = 20;
const RATE_WINDOW_SECONDS = 60;

/**
 * The portal counterpart to `withAction` (ADR-013 / §7). `withAction` can't
 * serve the client portal — it hard-calls `getAuthCtx()`, which requires a
 * session — so unauthenticated, token-scoped portal mutations get their own
 * wrapper. Same `ActionResult` envelope so the client forms (useActionForm)
 * behave identically.
 *
 * Pipeline: validate → rate-limit by IP (BEFORE touching the token, so guessing
 * is throttled regardless of validity, §7) → resolve the token to a PortalCtx →
 * assert the token's capability matches → run the handler. Every failure is a
 * returned envelope; an invalid/expired/revoked/wrong-capability token all map
 * to the SAME UNAUTHORIZED result (no existence leak). The input schema MUST
 * include the raw `token`.
 */
export function withPortalAction<TSchema extends z.ZodType, TData>(
  schema: TSchema,
  capability: PortalCtx["capability"],
  handler: (data: z.infer<TSchema>, ctx: PortalCtx) => Promise<TData>,
): (input: unknown) => Promise<ActionResult<TData>> {
  return async (input: unknown): Promise<ActionResult<TData>> => {
    // 1. VALIDATE (returned, not thrown — parity with withAction).
    const parsed = schema.safeParse(input);
    if (!parsed.success) {
      const fieldErrors = z.flattenError(parsed.error).fieldErrors as Record<
        string,
        string[]
      >;
      return {
        ok: false,
        error: {
          code: "VALIDATION",
          message: "The submitted data is invalid.",
          fieldErrors,
        },
      };
    }

    try {
      // 2. RATE-LIMIT by client IP, before resolving the token (§7). Fail-open.
      const ip = clientIp(await headers());
      const allowed = await checkFixedWindow(
        `portal:action:${ip}`,
        RATE_LIMIT,
        RATE_WINDOW_SECONDS,
      );
      if (!allowed) {
        return {
          ok: false,
          error: {
            code: "RATE_LIMITED",
            message: "Too many attempts. Please wait a moment and try again.",
          },
        };
      }

      // 3. RESOLVE the token → PortalCtx (the credential; no session).
      // Every portal input schema carries `token` — read it off the parsed data.
      const { token } = parsed.data as { token: string };
      const ctx = await getPortalCtx(token);
      // 4. AUTHORIZE: valid token AND the right capability. A wrong/expired/
      //    revoked/wrong-capability token is indistinguishable (§7 — no leak).
      if (!ctx || ctx.capability !== capability) {
        return {
          ok: false,
          error: {
            code: "UNAUTHORIZED",
            message: "This link is invalid or has expired.",
          },
        };
      }

      // 5-7. Handler owns the scoped DAL calls (which pair their own portal audit).
      const data = await handler(parsed.data, ctx);
      return { ok: true, data };
    } catch (error) {
      // Expected + user-safe (TransitionError, NotFound, …) → envelope.
      if (error instanceof DomainError) {
        return {
          ok: false,
          error: { code: error.code, message: error.message },
        };
      }
      captureError(error);
      log.error("unhandled portal action error", {
        capability,
        error: error instanceof Error ? error.message : String(error),
      });
      if (process.env.NODE_ENV !== "production") throw error;
      return {
        ok: false,
        error: { code: "INTERNAL", message: GENERIC_MESSAGE },
      };
    }
  };
}
