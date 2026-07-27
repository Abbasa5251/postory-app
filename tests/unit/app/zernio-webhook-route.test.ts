import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadFixture, signBody } from "../../helpers/zernio-signature";

/**
 * Route-level tests for /api/webhooks/zernio (F3, ADR-006) — driven by the
 * recorded fixture payloads (§11: valid, invalid-signature, replayed; the
 * out-of-order half of the matrix lives in the processor's job tests, where
 * ordering actually matters). The exported POST is called with real Request
 * objects; the DAL, Inngest client, and env are mocked at their module
 * boundary — verification itself runs the real HMAC code.
 */

const SECRET = "route-test-secret";

const { mockEnv, insertWebhookEvent, send } = vi.hoisted(() => ({
  mockEnv: {
    ZERNIO_WEBHOOK_SECRET: "route-test-secret" as string | undefined,
  },
  insertWebhookEvent: vi.fn(),
  send: vi.fn(),
}));
vi.mock("@/lib/env/server", () => ({ env: mockEnv }));
vi.mock("@/server/dal/webhook-events", () => ({ insertWebhookEvent }));
vi.mock("@/server/jobs/client", () => ({ inngest: { send } }));
vi.mock("@/server/services/observability", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { POST } from "@/app/api/webhooks/zernio/route";

beforeEach(() => {
  vi.clearAllMocks();
  mockEnv.ZERNIO_WEBHOOK_SECRET = SECRET;
  insertWebhookEvent.mockResolvedValue({ id: "we_1", duplicate: false });
  send.mockResolvedValue({ ids: ["evt"] });
});

function request(rawBody: string, signature?: string | null): Request {
  const headers = new Headers({ "content-type": "application/json" });
  if (signature !== null) {
    headers.set("x-zernio-signature", signature ?? signBody(rawBody, SECRET));
  }
  return new Request("http://test/api/webhooks/zernio", {
    method: "POST",
    headers,
    body: rawBody,
  });
}

describe("POST /api/webhooks/zernio — valid deliveries", () => {
  it("post.published: verifies, persists, enqueues with a deterministic id + per-post key, 200s", async () => {
    const raw = loadFixture("post.published.json");
    const res = await POST(request(raw));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, duplicate: false });

    // Persisted verbatim under the payload's stable event id.
    expect(insertWebhookEvent).toHaveBeenCalledWith({
      provider: "zernio",
      providerEventId: "evt_pub_001",
      payload: JSON.parse(raw),
    });

    // Deterministic Inngest event id + per-post serialization key.
    const [sent] = send.mock.calls[0]!;
    expect(sent.id).toBe("zernio-webhook-evt_pub_001");
    expect(sent.name).toBe("webhook/zernio.received");
    expect(sent.data).toEqual({
      providerEventId: "evt_pub_001",
      event: "post.published",
      concurrencyKey: "post:zp_fixture_1",
    });
  });

  it.each([
    ["post.failed.json", "evt_fail_001", "post:zp_fixture_3"],
    ["post.published.mixed.json", "evt_pub_002", "post:zp_fixture_2"],
    ["post.partial.json", "evt_part_001", "post:zp_fixture_4"],
  ])("%s is accepted and keyed on its post", async (fixture, eventId, key) => {
    const raw = loadFixture(fixture);
    const res = await POST(request(raw));
    expect(res.status).toBe(200);
    const [sent] = send.mock.calls[0]!;
    expect(sent.id).toBe(`zernio-webhook-${eventId}`);
    expect(sent.data.concurrencyKey).toBe(key);
  });

  it("account.disconnected: accepted, keyed on the event id (no post)", async () => {
    const raw = loadFixture("account.disconnected.json");
    const res = await POST(request(raw));
    expect(res.status).toBe(200);
    const [sent] = send.mock.calls[0]!;
    expect(sent.data.concurrencyKey).toBe("evt_acc_001");
  });

  it("unknown-but-signed events (webhook.test) are still ingested and 200'd", async () => {
    const raw = loadFixture("unknown-event.json");
    const res = await POST(request(raw));
    expect(res.status).toBe(200);
    expect(insertWebhookEvent).toHaveBeenCalledWith(
      expect.objectContaining({ providerEventId: "evt_test_001" }),
    );
  });

  it("replayed delivery: still 200 with duplicate:true, event re-sent (Inngest id dedupes)", async () => {
    insertWebhookEvent.mockResolvedValue({ id: "we_1", duplicate: true });
    const raw = loadFixture("post.published.json");
    const res = await POST(request(raw));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, duplicate: true });
    // The re-send self-heals a lost first send; the deterministic id makes it
    // a no-op otherwise.
    expect(send).toHaveBeenCalledOnce();
  });
});

describe("POST /api/webhooks/zernio — rejections", () => {
  it("401 on a signature computed with the wrong secret, nothing persisted", async () => {
    const raw = loadFixture("post.published.json");
    const res = await POST(request(raw, signBody(raw, "not-the-secret")));
    expect(res.status).toBe(401);
    expect(await res.text()).toBe(""); // no info leak
    expect(insertWebhookEvent).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("401 on a missing signature header", async () => {
    const raw = loadFixture("post.published.json");
    const res = await POST(request(raw, null));
    expect(res.status).toBe(401);
    expect(insertWebhookEvent).not.toHaveBeenCalled();
  });

  it("401 when the body was tampered with after signing", async () => {
    const raw = loadFixture("post.published.json");
    const tampered = raw.replace("zp_fixture_1", "zp_evil_post");
    const res = await POST(request(tampered, signBody(raw, SECRET)));
    expect(res.status).toBe(401);
    expect(insertWebhookEvent).not.toHaveBeenCalled();
  });

  it("400 on a correctly-signed but malformed JSON body", async () => {
    // .json.txt: deliberately invalid JSON — a .json extension trips every
    // JSON-scanning tool (Biome/prettier) on a file that can never parse.
    const raw = loadFixture("malformed.json.txt");
    const res = await POST(request(raw));
    expect(res.status).toBe(400);
    expect(insertWebhookEvent).not.toHaveBeenCalled();
  });

  it("400 on signed JSON without the envelope's `event` field", async () => {
    const raw = JSON.stringify({ id: "evt_x", nope: true });
    const res = await POST(request(raw));
    expect(res.status).toBe(400);
    expect(insertWebhookEvent).not.toHaveBeenCalled();
  });

  it("503 when ZERNIO_WEBHOOK_SECRET is unconfigured (Zernio retries later)", async () => {
    mockEnv.ZERNIO_WEBHOOK_SECRET = undefined;
    const raw = loadFixture("post.published.json");
    const res = await POST(request(raw, "deadbeef"));
    expect(res.status).toBe(503);
    expect(insertWebhookEvent).not.toHaveBeenCalled();
  });

  it("an ingest failure propagates (→ 500) so Zernio redelivers", async () => {
    insertWebhookEvent.mockRejectedValue(new Error("db down"));
    const raw = loadFixture("post.published.json");
    await expect(POST(request(raw))).rejects.toThrow("db down");
  });
});

describe("POST /api/webhooks/zernio — id derivation fallback", () => {
  it("a signed payload without a stable id falls back to the body hash", async () => {
    const raw = JSON.stringify({ event: "mystery.event", something: 1 });
    const res = await POST(request(raw));
    expect(res.status).toBe(200);
    const [{ providerEventId }] = insertWebhookEvent.mock.calls[0]!;
    expect(providerEventId).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});
