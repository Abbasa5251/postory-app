import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getWebhookEventByProviderId,
  insertWebhookEvent,
  markWebhookEventError,
  markWebhookEventProcessed,
  resolveAccountByZernioAccountId,
  resolvePostByZernioPostId,
} from "@/server/dal/webhook-events";
import {
  captureInserts,
  captureUpdate,
  makeSelectChain,
  renderedSql,
  renderedWhere,
} from "../helpers/db-mock";

/**
 * F3 webhook-events DAL — the DOCUMENTED exception to ctx-first org scoping
 * (AGENTS.md §6), same class as listOrgIdsForSweep: deliveries arrive before
 * org resolution, so ingest + unique-key resolution are deliberately
 * un-scoped. These tests assert the exception CONSCIOUSLY (per
 * tests/authz/README.md): no org predicate where none can exist, resolvers
 * expose only the resolution tuple (never content), ingest dedupes on the
 * (provider, provider_event_id) unique, and the processor back-fills org_id.
 */

const { select, insert, update } = vi.hoisted(() => ({
  select: vi.fn(),
  insert: vi.fn(),
  update: vi.fn(),
}));
vi.mock("@/db/db", () => ({ db: { select, insert, update } }));

beforeEach(() => {
  select.mockReset();
  insert.mockReset();
  update.mockReset();
});

function type(values: unknown) {
  return values as Record<string, unknown>;
}

describe("insertWebhookEvent — route-side ingest, replay-safe", () => {
  it("inserts provider/providerEventId/payload with NO org_id (arrives before resolution)", async () => {
    const inserts = captureInserts(insert, [{ id: "we_1" }]);
    const result = await insertWebhookEvent({
      provider: "zernio",
      providerEventId: "evt_1",
      payload: { event: "post.published" },
    });
    expect(result).toEqual({ id: "we_1", duplicate: false });
    expect(inserts).toHaveLength(1);
    const values = type(inserts[0]!.values);
    expect(values.provider).toBe("zernio");
    expect(values.providerEventId).toBe("evt_1");
    // org_id is nullable-by-design here; the processor back-fills it.
    expect(values).not.toHaveProperty("orgId");
  });

  it("reports duplicate:true on a redelivery (conflict → existing row looked up)", async () => {
    captureInserts(insert, []); // onConflictDoNothing matched the unique → no row
    const chain = makeSelectChain(select, [
      {
        id: "we_1",
        provider: "zernio",
        providerEventId: "evt_1",
        payload: {},
        processedAt: null,
        error: null,
      },
    ]);
    const result = await insertWebhookEvent({
      provider: "zernio",
      providerEventId: "evt_1",
      payload: { event: "post.published" },
    });
    expect(result).toEqual({ id: "we_1", duplicate: true });
    const query = renderedWhere(chain);
    expect(query.params).toEqual(["zernio", "evt_1"]);
  });
});

describe("getWebhookEventByProviderId — job-side load", () => {
  it("filters on (provider, provider_event_id) — the unique key, no org predicate", async () => {
    const chain = makeSelectChain(select, []);
    const row = await getWebhookEventByProviderId("zernio", "evt_404");
    expect(row).toBeNull();
    const query = renderedWhere(chain);
    expect(query.sql).toContain("provider");
    expect(query.sql).toContain("provider_event_id");
    expect(query.params).toEqual(["zernio", "evt_404"]);
  });
});

describe("markWebhookEventProcessed / markWebhookEventError — processor stamps", () => {
  it("processed: stamps processed_at, back-fills org_id, records the note", async () => {
    const upd = captureUpdate(update, []);
    await markWebhookEventProcessed("we_1", {
      orgId: "org_1",
      note: "ignored:webhook.test",
    });
    const set = type(upd.set);
    expect(set.processedAt).toBeInstanceOf(Date);
    expect(set.orgId).toBe("org_1");
    expect(set.error).toBe("ignored:webhook.test");
    expect(renderedSql(upd.where!).params).toContain("we_1");
  });

  it("processed with no opts leaves org/error untouched", async () => {
    const upd = captureUpdate(update, []);
    await markWebhookEventProcessed("we_1");
    const set = type(upd.set);
    expect(set.processedAt).toBeInstanceOf(Date);
    expect(set).not.toHaveProperty("orgId");
    expect(set).not.toHaveProperty("error");
  });

  it("error: records the failure but leaves processed_at NULL (stays in the F4 unprocessed tail), guarded on unprocessed", async () => {
    const upd = captureUpdate(update, []);
    await markWebhookEventError("we_1", "boom");
    const set = type(upd.set);
    expect(set.error).toBe("boom");
    expect(set).not.toHaveProperty("processedAt");
    const where = renderedSql(upd.where!);
    // A late onFailure can't scribble over an already-processed delivery.
    expect(where.sql).toContain('"processed_at" is null');
  });
});

describe("resolvers — deliberately UN-scoped unique-key resolution (job-only)", () => {
  it("resolvePostByZernioPostId: keys on posts_zernio_post_uidx, returns the resolution tuple only", async () => {
    const chain = makeSelectChain(select, [
      {
        orgId: "org_1",
        postId: "post_1",
        brandId: "brand_1",
        status: "SCHEDULED",
      },
    ]);
    const resolved = await resolvePostByZernioPostId("zp_1");
    const query = renderedWhere(chain);
    // The documented exception: NO org predicate — the org is the OUTPUT.
    expect(query.sql).not.toContain("org_id =");
    expect(query.sql).toContain("zernio_post_id");
    expect(query.params).toEqual(["zp_1"]);
    // Resolution tuple only — ids + status for CAS context, never content.
    expect(resolved).toEqual({
      orgId: "org_1",
      postId: "post_1",
      brandId: "brand_1",
      status: "SCHEDULED",
    });
  });

  it("resolvePostByZernioPostId: null when nothing matches (drift, F4 territory)", async () => {
    makeSelectChain(select, []);
    expect(await resolvePostByZernioPostId("zp_unknown")).toBeNull();
  });

  it("resolveAccountByZernioAccountId: keys on social_accounts_zernio_account_uidx, tuple only", async () => {
    const chain = makeSelectChain(select, [
      {
        orgId: "org_1",
        brandId: "brand_1",
        socialAccountId: "acc_1",
        platform: "instagram",
        handle: "acme",
      },
    ]);
    const resolved = await resolveAccountByZernioAccountId("zacc_1");
    const query = renderedWhere(chain);
    expect(query.sql).not.toContain("org_id =");
    expect(query.sql).toContain("zernio_account_id");
    expect(query.params).toEqual(["zacc_1"]);
    expect(resolved).toEqual({
      orgId: "org_1",
      brandId: "brand_1",
      socialAccountId: "acc_1",
      platform: "instagram",
      handle: "acme",
    });
  });

  it("resolveAccountByZernioAccountId: null when nothing matches", async () => {
    makeSelectChain(select, []);
    expect(await resolveAccountByZernioAccountId("zacc_unknown")).toBeNull();
  });
});
