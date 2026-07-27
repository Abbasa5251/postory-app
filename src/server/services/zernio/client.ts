import "server-only";
import type { z } from "zod";
import { env } from "@/lib/env/server";
import { ZernioError } from "./errors";
import {
  accountsHealthResponseSchema,
  accountsResponseSchema,
  connectResponseSchema,
  normalizeAccount,
  normalizePostCreate,
  postCreateResponseSchema,
  postUpdateResponseSchema,
  profileCreateResponseSchema,
  type AccountHealthEntry,
  type NormalizedAccount,
} from "./schemas";

/**
 * Zernio API client — the single module that speaks Zernio's wire format
 * (the publishing sibling of the OpenRouter service, ADR-012 ethos). Owns the
 * base URL, auth header, timeout, error mapping, and zod response parsing.
 * Only the interactive OAuth touchpoints (connect-init, callback) call it from
 * a request handler; that inline use is the ADR-014 carve-out from ADR-003.
 *
 * ⚠️ VERIFY (§3): request paths below match the documented quickstart
 * (`/profiles`, `/connect/{platform}`, `/accounts`); the health path and the
 * disconnect verb/path are best-effort and flagged inline — confirm against the
 * live API / OpenAPI before B3 ships.
 */

const BASE_URL = "https://zernio.com/api/v1";
const TIMEOUT_MS = 15_000;

function apiKey(): string {
  // Lazy (like getRedis): unset is fine for local/CI builds and the mocked unit
  // suites; a real call without the key fails loudly here.
  if (!env.ZERNIO_API_KEY) {
    throw new ZernioError("ZERNIO_API_KEY is not configured.", {
      code: "NOT_CONFIGURED",
    });
  }
  return env.ZERNIO_API_KEY;
}

type RequestOptions = {
  method?: string;
  query?: Record<string, string | undefined>;
  body?: unknown;
  /** Idempotency-Key header, derived from our entity id (§7 I2). */
  idempotencyKey?: string;
  /**
   * `x-request-id` header — Zernio's documented idempotency key for POST
   * /v1/posts (~5-min window; a repeat returns the original post). Distinct
   * from `idempotencyKey`/`Idempotency-Key`, which the create-post endpoint
   * does NOT honor. Derive from our post id.
   */
  requestId?: string;
};

/** Fetch + auth + timeout + HTTP-error mapping. Returns the raw Response. */
async function rawRequest(
  path: string,
  opts: RequestOptions,
): Promise<Response> {
  const url = new URL(`${BASE_URL}${path}`);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v !== undefined) url.searchParams.set(k, v);
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey()}`,
  };
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  if (opts.idempotencyKey) headers["Idempotency-Key"] = opts.idempotencyKey;
  if (opts.requestId) headers["x-request-id"] = opts.requestId;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, {
      method: opts.method ?? "GET",
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: controller.signal,
    });
  } catch (cause) {
    throw new ZernioError(
      `Zernio request failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      { code: "NETWORK" },
    );
  } finally {
    clearTimeout(timeout);
  }

  if (!res.ok) {
    // Best-effort parse of the error body so specific callers can act on it
    // (e.g. the create-post 409 dedup carries `details.existingPostId`). The
    // body is attached to the ZernioError, never surfaced to end users.
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    throw new ZernioError(`Zernio API returned ${res.status}`, {
      code: "HTTP_ERROR",
      status: res.status,
      body,
    });
  }
  return res;
}

/** rawRequest + JSON parse + zod validation of the body. */
async function request<TSchema extends z.ZodType>(
  path: string,
  schema: TSchema,
  opts: RequestOptions = {},
): Promise<z.infer<TSchema>> {
  const res = await rawRequest(path, opts);
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    throw new ZernioError("Zernio returned a non-JSON body.", {
      code: "BAD_RESPONSE",
    });
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    throw new ZernioError("Zernio response failed schema validation.", {
      code: "BAD_RESPONSE",
    });
  }
  return parsed.data;
}

/**
 * Create a Zernio profile (lazy, once per brand — ADR-009). `idempotencyKey`
 * should be derived from our brand id so a retry never creates a second
 * profile. Returns the Zernio profile id (`_id`).
 */
export async function createProfile(
  name: string,
  idempotencyKey: string,
): Promise<string> {
  const { profile } = await request("/profiles", profileCreateResponseSchema, {
    method: "POST",
    body: { name },
    idempotencyKey,
  });
  return profile._id;
}

/**
 * Get the OAuth authorize URL for a platform on a profile. `redirectUrl` is our
 * callback (best-effort — VERIFY whether Zernio honors it as a param vs. a
 * dashboard-configured callback; our flow does not depend on Zernio echoing
 * state, it uses a signed state cookie).
 */
export async function getConnectUrl(
  zernioSlug: string,
  profileId: string,
  redirectUrl?: string,
): Promise<string> {
  const { authUrl } = await request(
    `/connect/${zernioSlug}`,
    connectResponseSchema,
    { query: { profileId, redirectUrl } },
  );
  return authUrl;
}

/** List the connected accounts on a profile, normalized to our columns. */
export async function listAccounts(
  profileId: string,
): Promise<NormalizedAccount[]> {
  const { accounts } = await request("/accounts", accountsResponseSchema, {
    query: { profileId },
  });
  return accounts.map(normalizeAccount);
}

/**
 * Fetch per-account health for a profile. ⚠️ VERIFY (§3): path + shape are
 * best-effort. Returns raw health entries; callers map to status via
 * `healthToStatus`.
 */
export async function getAccountsHealth(
  profileId: string,
): Promise<AccountHealthEntry[]> {
  const { accounts } = await request(
    "/accounts/health",
    accountsHealthResponseSchema,
    { query: { profileId } },
  );
  return accounts;
}

/**
 * Disconnect a connected account (stops Zernio account-day billing). ⚠️ VERIFY
 * (§3): verb/path best-effort (DELETE /accounts/{id}). Idempotent-safe: a 404
 * for an already-removed account is swallowed so a retry, or a race with our
 * own hard-delete, doesn't fail the action.
 */
export async function disconnectAccount(
  zernioAccountId: string,
): Promise<void> {
  try {
    await rawRequest(`/accounts/${encodeURIComponent(zernioAccountId)}`, {
      method: "DELETE",
    });
  } catch (error) {
    if (error instanceof ZernioError && error.status === 404) return;
    throw error;
  }
}

/** One media reference in a Zernio post (public HTTPS URL — Zernio pulls it). */
export type ZernioMediaItem = {
  type: "image" | "video" | "gif" | "document";
  url: string;
  altText?: string;
};

/** One platform target in a Zernio post (F1). */
export type ZernioPlatformEntry = {
  /** Zernio platform slug (from PlatformConfig.zernioSlug, not our enum). */
  platform: string;
  /** The connected account's Zernio id (social_accounts.zernio_account_id). */
  accountId: string;
  /** Per-platform caption override (POSTORY's per-platform captions, C3). */
  customContent?: string;
  /** Per-platform media override (POSTORY's per-platform attachments, C4). */
  customMedia?: ZernioMediaItem[];
  /** Per-platform required/optional data (e.g. YouTube title, TikTok consent). */
  platformSpecificData?: Record<string, unknown>;
};

export type CreatePostInput = {
  /** Base caption; per-platform overrides ride each entry's `customContent`. */
  content: string;
  title?: string;
  mediaItems?: ZernioMediaItem[];
  platforms: ZernioPlatformEntry[];
  /**
   * The absolute publish instant as an ISO-8601 UTC string. We resolve the
   * brand-tz wall time to UTC on our side (`wallTimeToUtc`) and send that
   * instant; `timezone` below travels as metadata (Zernio's spec example pairs
   * a `Z` instant with an IANA zone). ⚠️ VERIFY (§3, R1-style): confirm Zernio
   * does NOT re-interpret `scheduledFor` within `timezone` — if it does, every
   * non-UTC brand would publish offset-shifted.
   */
  scheduledFor: string;
  /** The brand's IANA zone, sent alongside the absolute instant (metadata). */
  timezone: string;
};

/**
 * Create a scheduled Zernio post (F1 — ADR-001: Zernio post created at schedule
 * time). `requestId` (our post id) rides the `x-request-id` header so an Inngest
 * step retry within Zernio's ~5-min window returns the original post instead of
 * duplicating it. Returns the Zernio post id to persist as `posts.zernio_post_id`.
 */
export async function createPost(
  input: CreatePostInput,
  requestId: string,
): Promise<{ zernioPostId: string }> {
  try {
    const raw = await request("/posts", postCreateResponseSchema, {
      method: "POST",
      body: input,
      requestId,
    });
    return normalizePostCreate(raw);
  } catch (error) {
    // Zernio's 24h content-hash dedup returns 409 when this exact content was
    // already scheduled to this account (independent of x-request-id — e.g. a
    // retry landing past the ~5-min id window, or an unschedule→reschedule of
    // unchanged content). The original post already exists at Zernio, so this is
    // an idempotent success: adopt `details.existingPostId` instead of failing
    // (which would revert our post to APPROVED while the Zernio post stays live).
    if (error instanceof ZernioError && error.status === 409) {
      const existingId = existingPostIdFrom(error.body);
      if (existingId) return { zernioPostId: existingId };
    }
    throw error;
  }
}

/** Pull `details.existingPostId` out of a Zernio 409 dedup body, if present. */
function existingPostIdFrom(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const details = (body as { details?: unknown }).details;
  if (typeof details !== "object" || details === null) return undefined;
  const id = (details as { existingPostId?: unknown }).existingPostId;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

export type UpdatePostInput = {
  /**
   * The new absolute publish instant as an ISO-8601 UTC string — same
   * semantics (and the same §3 VERIFY caveat) as `CreatePostInput.scheduledFor`.
   */
  scheduledFor: string;
  /** The brand's IANA zone, sent alongside the absolute instant (metadata). */
  timezone: string;
};

/**
 * Reschedule an existing Zernio post (F2 calendar drag): PUT with a partial
 * body — the spec applies only the fields sent, so content/platforms/accounts
 * are untouched and only the schedule moves. Naturally idempotent (same
 * absolute values → same result); `x-request-id` is documented for POST /posts
 * only, so no idempotency header is sent. Deliberately does NOT swallow 404
 * (unlike `deletePost`): a missing Zernio post mid-reschedule IS drift — the
 * job must see it and classify (404/400 → non-retryable).
 */
export async function updatePost(
  zernioPostId: string,
  input: UpdatePostInput,
): Promise<{ status?: string }> {
  const raw = await request(
    `/posts/${encodeURIComponent(zernioPostId)}`,
    postUpdateResponseSchema,
    { method: "PUT", body: input },
  );
  return { status: raw.post?.status };
}

/**
 * Delete a Zernio post (F1 unschedule). Idempotent-safe: a 404 for an
 * already-removed post is swallowed (mirrors `disconnectAccount`) so a retry or
 * a race doesn't fail the job.
 */
export async function deletePost(zernioPostId: string): Promise<void> {
  try {
    await rawRequest(`/posts/${encodeURIComponent(zernioPostId)}`, {
      method: "DELETE",
    });
  } catch (error) {
    if (error instanceof ZernioError && error.status === 404) return;
    throw error;
  }
}
