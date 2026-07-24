import "server-only";

/**
 * Infrastructure error for the Zernio integration — NOT a DomainError (those
 * are for business rules, §9). A ZernioError thrown inside a `withAction`
 * handler surfaces as INTERNAL (Zernio being down is a genuine server-side
 * failure, reported via Sentry); the interactive connect/callback route
 * handlers catch it explicitly and redirect with an error flag (ADR-014).
 */
export class ZernioError extends Error {
  readonly code: string;
  /** HTTP status from Zernio, when the failure was an API response. */
  readonly status?: number;
  /**
   * The parsed JSON error body, when one was returned (best-effort). Callers
   * that need to act on a specific failure — e.g. the create-post 409 dedup,
   * whose body carries `details.existingPostId` — read it from here. Never
   * surfaced to end users.
   */
  readonly body?: unknown;

  constructor(
    message: string,
    opts: { code?: string; status?: number; body?: unknown } = {},
  ) {
    super(message);
    this.name = "ZernioError";
    this.code = opts.code ?? "ZERNIO_ERROR";
    this.status = opts.status;
    this.body = opts.body;
  }
}
