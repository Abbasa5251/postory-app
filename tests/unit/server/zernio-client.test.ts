import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPost,
  createProfile,
  deletePost,
  disconnectAccount,
  getConnectUrl,
  listAccounts,
  updatePost,
} from "@/server/services/zernio/client";
import { ZernioError } from "@/server/services/zernio/errors";

/**
 * Seam C (Zernio service client): the HTTP boundary is mocked; we assert the
 * request SHAPE (path, query, auth header, idempotency key, body) and the
 * response parsing / error mapping through the zod schemas. No network.
 */

const fetchMock = vi.fn();

// t3-env snapshots process.env at import, so stubEnv doesn't reach it; mock the
// env module with a mutable key (the codebase's vi.hoisted pattern, cf. @/db/db).
const { mockEnv } = vi.hoisted(() => ({
  mockEnv: { ZERNIO_API_KEY: "test-key" as string | undefined },
}));
vi.mock("@/lib/env/server", () => ({ env: mockEnv }));

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

beforeEach(() => {
  mockEnv.ZERNIO_API_KEY = "test-key";
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The (url, init) of the single fetch call. */
function lastCall() {
  expect(fetchMock).toHaveBeenCalledOnce();
  const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
  return { url: url.toString(), init };
}

describe("createProfile", () => {
  it("POSTs /profiles with name body, bearer auth, idempotency key; returns _id", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ profile: { _id: "zp_1" } }));
    const id = await createProfile("Acme", "brand_1");
    expect(id).toBe("zp_1");

    const { url, init } = lastCall();
    expect(url).toBe("https://zernio.com/api/v1/profiles");
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer test-key");
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["Idempotency-Key"]).toBe("brand_1");
    expect(JSON.parse(init.body as string)).toEqual({ name: "Acme" });
  });
});

describe("getConnectUrl", () => {
  it("GETs /connect/{slug} with profileId + redirectUrl and returns authUrl", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ authUrl: "https://instagram.com/oauth?x=1" }),
    );
    const authUrl = await getConnectUrl("instagram", "zp_1", "https://app/cb");
    expect(authUrl).toBe("https://instagram.com/oauth?x=1");

    const { url } = lastCall();
    expect(url).toContain("https://zernio.com/api/v1/connect/instagram");
    expect(url).toContain("profileId=zp_1");
    expect(url).toContain("redirectUrl=https%3A%2F%2Fapp%2Fcb");
  });
});

describe("listAccounts", () => {
  it("normalizes the accounts array", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        accounts: [
          { _id: "a1", platform: "instagram", username: "@acme" },
          {
            _id: "a2",
            platform: "tiktok",
            profilePicture: "http://img",
          },
        ],
        hasAnalyticsAccess: false,
      }),
    );
    const accounts = await listAccounts("zp_1");
    expect(accounts).toEqual([
      {
        zernioAccountId: "a1",
        platform: "instagram",
        handle: "@acme",
        avatarUrl: null,
      },
      {
        zernioAccountId: "a2",
        platform: "tiktok",
        handle: "a2",
        avatarUrl: "http://img",
      },
    ]);
    expect(lastCall().url).toContain("profileId=zp_1");
  });
});

describe("error mapping", () => {
  it("throws NOT_CONFIGURED when the API key is unset", async () => {
    mockEnv.ZERNIO_API_KEY = undefined;
    await expect(listAccounts("zp_1")).rejects.toMatchObject({
      name: "ZernioError",
      code: "NOT_CONFIGURED",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("maps a non-2xx response to ZernioError with the status", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: "boom" }, 500));
    await expect(listAccounts("zp_1")).rejects.toMatchObject({
      code: "HTTP_ERROR",
      status: 500,
    });
  });

  it("maps a schema-invalid body to BAD_RESPONSE", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ wrong: "shape" }));
    await expect(listAccounts("zp_1")).rejects.toMatchObject({
      code: "BAD_RESPONSE",
    });
  });

  it("maps a network failure to ZernioError NETWORK", async () => {
    fetchMock.mockRejectedValue(new Error("ECONNREFUSED"));
    await expect(listAccounts("zp_1")).rejects.toMatchObject({
      code: "NETWORK",
    });
  });
});

describe("createPost (F1)", () => {
  const input = {
    content: "hi",
    platforms: [
      { platform: "instagram", accountId: "z_ig", customContent: "hi" },
    ],
    scheduledFor: "2026-08-01T16:00:00.000Z",
    timezone: "America/Los_Angeles",
  };

  it("POSTs /posts with the x-request-id header; returns post._id", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ post: { _id: "zp_1" } }));
    const result = await createPost(input, "post_1");
    expect(result).toEqual({ zernioPostId: "zp_1" });
    const { url, init } = lastCall();
    expect(url).toBe("https://zernio.com/api/v1/posts");
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(headers["x-request-id"]).toBe("post_1");
  });

  it("adopts existingPost on an x-request-id retry (HTTP 200)", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ existingPost: { _id: "zp_1" } }),
    );
    expect(await createPost(input, "post_1")).toEqual({ zernioPostId: "zp_1" });
  });

  it("treats a 409 content-dedup as idempotent success (details.existingPostId)", async () => {
    // Zernio's 24h content-hash dedup — the original post already exists, so
    // creating again must NOT fail (which would strand our post).
    fetchMock.mockResolvedValue(
      jsonResponse(
        { error: "dupe", details: { existingPostId: "zp_orig" } },
        409,
      ),
    );
    expect(await createPost(input, "post_1")).toEqual({
      zernioPostId: "zp_orig",
    });
  });

  it("rethrows a 409 with no existingPostId, and other non-2xx errors", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: "dupe" }, 409));
    await expect(createPost(input, "post_1")).rejects.toMatchObject({
      code: "HTTP_ERROR",
      status: 409,
    });
    fetchMock.mockResolvedValue(jsonResponse({ error: "boom" }, 500));
    await expect(createPost(input, "post_1")).rejects.toMatchObject({
      status: 500,
    });
  });
});

describe("updatePost (F2 reschedule)", () => {
  const input = {
    scheduledFor: "2026-08-03T14:00:00.000Z",
    timezone: "America/Los_Angeles",
  };

  it("PUTs /posts/{id} with exactly the partial schedule body; returns post.status", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        message: "ok",
        post: { _id: "zp_1", status: "scheduled" },
      }),
    );
    const result = await updatePost("zp_1", input);
    expect(result).toEqual({ status: "scheduled" });

    const { url, init } = lastCall();
    expect(url).toBe("https://zernio.com/api/v1/posts/zp_1");
    expect(init.method).toBe("PUT");
    // Partial update: ONLY the schedule fields — content/platforms untouched.
    expect(JSON.parse(init.body as string)).toEqual(input);
    const headers = init.headers as Record<string, string>;
    expect(headers["x-request-id"]).toBeUndefined();
    expect(headers["Idempotency-Key"]).toBeUndefined();
  });

  it("path-encodes the Zernio post id", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ post: { _id: "a/b" } }));
    await updatePost("a/b", input);
    const { url } = lastCall();
    expect(url).toBe("https://zernio.com/api/v1/posts/a%2Fb");
  });

  it("tolerates a response without post (lenient schema)", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ message: "Post updated" }));
    expect(await updatePost("zp_1", input)).toEqual({ status: undefined });
  });

  it("maps a non-JSON body to BAD_RESPONSE", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error("not json");
      },
    } as unknown as Response);
    await expect(updatePost("zp_1", input)).rejects.toMatchObject({
      code: "BAD_RESPONSE",
    });
  });

  it("does NOT swallow 404/400 — a missing/uneditable Zernio post is drift the job must see", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: "gone" }, 404));
    await expect(updatePost("zp_1", input)).rejects.toMatchObject({
      code: "HTTP_ERROR",
      status: 404,
    });

    fetchMock.mockResolvedValue(jsonResponse({ error: "not editable" }, 400));
    await expect(updatePost("zp_1", input)).rejects.toMatchObject({
      code: "HTTP_ERROR",
      status: 400,
    });
  });
});

describe("deletePost (F1)", () => {
  it("DELETEs /posts/{id} and swallows a 404", async () => {
    fetchMock.mockResolvedValue(jsonResponse({}, 200));
    await deletePost("zp_1");
    const { url, init } = lastCall();
    expect(url).toBe("https://zernio.com/api/v1/posts/zp_1");
    expect(init.method).toBe("DELETE");

    fetchMock.mockResolvedValue(jsonResponse({}, 404));
    await expect(deletePost("zp_1")).resolves.toBeUndefined();

    fetchMock.mockResolvedValue(jsonResponse({}, 500));
    await expect(deletePost("zp_1")).rejects.toBeInstanceOf(ZernioError);
  });
});

describe("disconnectAccount", () => {
  it("DELETEs /accounts/{id}", async () => {
    fetchMock.mockResolvedValue(jsonResponse({}, 200));
    await disconnectAccount("a1");
    const { url, init } = lastCall();
    expect(url).toBe("https://zernio.com/api/v1/accounts/a1");
    expect(init.method).toBe("DELETE");
  });

  it("swallows a 404 (already disconnected) but rethrows other errors", async () => {
    fetchMock.mockResolvedValue(jsonResponse({}, 404));
    await expect(disconnectAccount("a1")).resolves.toBeUndefined();

    fetchMock.mockResolvedValue(jsonResponse({}, 500));
    await expect(disconnectAccount("a1")).rejects.toBeInstanceOf(ZernioError);
  });
});
