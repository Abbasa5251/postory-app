import { beforeEach, describe, expect, it, vi } from "vitest";
import * as z from "zod";
import { NotFoundError } from "@/server/domain/errors";
import type { PortalCtx } from "@/server/dal/types";

/**
 * withPortalAction (E4) — the session-less portal counterpart to withAction.
 * Proves the pipeline: validate → rate-limit by IP (before the token) → resolve
 * the token → assert capability → run handler, all mapped to the ActionResult
 * envelope. A wrong/expired/wrong-capability token is indistinguishable
 * (UNAUTHORIZED, no leak); rate-limit trips return RATE_LIMITED; DomainErrors
 * from the handler come back as their code.
 */
const { headers, getPortalCtx, checkFixedWindow, clientIp } = vi.hoisted(
  () => ({
    headers: vi.fn(async () => new Headers({ "x-real-ip": "1.2.3.4" })),
    getPortalCtx: vi.fn(),
    checkFixedWindow: vi.fn(),
    clientIp: vi.fn(() => "1.2.3.4"),
  }),
);
vi.mock("next/headers", () => ({ headers }));
vi.mock("@/server/auth/portal-context", () => ({ getPortalCtx }));
vi.mock("@/server/services/redis/rate-limit", () => ({
  checkFixedWindow,
  clientIp,
}));
vi.mock("@/server/services/observability", () => ({
  captureError: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { withPortalAction } from "@/server/actions/with-portal-action";

const schema = z.object({ token: z.string().min(1), postId: z.string() });
const approveCtx: PortalCtx = {
  orgId: "org_1",
  brandId: "brand_1",
  tokenId: "tok_1",
  capability: "approve",
  postIds: ["post_1"],
};

beforeEach(() => {
  vi.clearAllMocks();
  checkFixedWindow.mockResolvedValue(true);
  getPortalCtx.mockResolvedValue(approveCtx);
});

describe("withPortalAction", () => {
  it("runs the handler with the resolved ctx on a valid approve token", async () => {
    const handler = vi.fn(async (_data, ctx: PortalCtx) => ({
      brandId: ctx.brandId,
    }));
    const action = withPortalAction(schema, "approve", handler);
    const result = await action({ token: "t", postId: "post_1" });
    expect(result).toEqual({ ok: true, data: { brandId: "brand_1" } });
    expect(handler).toHaveBeenCalledOnce();
  });

  it("returns VALIDATION for bad input (before touching the token)", async () => {
    const action = withPortalAction(schema, "approve", vi.fn());
    const result = await action({ token: "" });
    expect(result).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
    expect(getPortalCtx).not.toHaveBeenCalled();
  });

  it("rate-limits by client IP before resolving the token", async () => {
    checkFixedWindow.mockResolvedValue(false);
    const action = withPortalAction(schema, "approve", vi.fn());
    const result = await action({ token: "t", postId: "post_1" });
    expect(result).toMatchObject({
      ok: false,
      error: { code: "RATE_LIMITED" },
    });
    expect(checkFixedWindow).toHaveBeenCalledWith(
      "portal:action:1.2.3.4",
      expect.any(Number),
      expect.any(Number),
    );
    expect(getPortalCtx).not.toHaveBeenCalled();
  });

  it("returns UNAUTHORIZED for an invalid/expired token", async () => {
    getPortalCtx.mockResolvedValue(null);
    const action = withPortalAction(schema, "approve", vi.fn());
    const result = await action({ token: "t", postId: "post_1" });
    expect(result).toMatchObject({
      ok: false,
      error: { code: "UNAUTHORIZED" },
    });
  });

  it("returns UNAUTHORIZED when the token capability doesn't match", async () => {
    getPortalCtx.mockResolvedValue({ ...approveCtx, capability: "report" });
    const handler = vi.fn();
    const action = withPortalAction(schema, "approve", handler);
    const result = await action({ token: "t", postId: "post_1" });
    expect(result).toMatchObject({
      ok: false,
      error: { code: "UNAUTHORIZED" },
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("maps a DomainError from the handler to its code (e.g. NOT_FOUND)", async () => {
    const action = withPortalAction(schema, "approve", async () => {
      throw new NotFoundError("post", "post_1");
    });
    const result = await action({ token: "t", postId: "post_1" });
    expect(result).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
  });
});
