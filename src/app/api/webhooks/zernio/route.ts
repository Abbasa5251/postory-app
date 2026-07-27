import {
  deriveProviderEventId,
  verifyZernioSignature,
  ZERNIO_SIGNATURE_HEADER,
  zernioWebhookEnvelopeSchema,
  zernioWebhookPostId,
  ZernioError,
} from "@/server/services/zernio";
import { insertWebhookEvent } from "@/server/dal/webhook-events";
import { inngest } from "@/server/jobs/client";
import { zernioWebhookReceivedEvent } from "@/server/jobs/events";
import { log } from "@/server/services/observability";

/**
 * Zernio webhook ingestion (F3, ADR-006): verify the HMAC signature against
 * the RAW body → persist to webhook_events (replay-safe unique) → enqueue the
 * Inngest processor → 200 fast. Orchestration only (§5) — verification lives
 * in services/zernio/webhook-verify, persistence in dal/webhook-events, all
 * business logic in the jobs/webhooks processor.
 *
 * Responses: 401 invalid/missing signature (no info leaked) · 503 secret
 * unconfigured (Zernio retries later) · 400 signed-but-unparsable body · 200
 * for every accepted delivery INCLUDING duplicates (a replay must not trigger
 * Zernio's retry storm) · an ingest/enqueue crash falls through as 500 so
 * Zernio redelivers.
 *
 * Rate limiting (§7 decision): NONE on this endpoint. The constant-time HMAC
 * check rejects forgeries before any DB/network work, an IP limiter could
 * drop legitimate Zernio redeliveries during publish bursts (exactly the
 * deliveries we must not lose — §8 "no scheduled post silently dropped"), and
 * Vercel's platform protection is the volumetric backstop.
 *
 * §13 hotspot: webhook signature verification path.
 */
export async function POST(req: Request): Promise<Response> {
  // Raw bytes FIRST — the signature covers the exact wire body; any parse
  // before verification would also give unauthenticated input a code path.
  const rawBody = await req.text();

  let verified: boolean;
  try {
    verified = verifyZernioSignature(
      rawBody,
      req.headers.get(ZERNIO_SIGNATURE_HEADER),
    );
  } catch (error) {
    if (error instanceof ZernioError && error.code === "CONFIG") {
      log.error("zernio webhook received but ZERNIO_WEBHOOK_SECRET is unset", {
        event: "webhook.zernio.unconfigured",
      });
      return new Response(null, { status: 503 });
    }
    throw error;
  }
  if (!verified) return new Response(null, { status: 401 });

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return new Response(null, { status: 400 });
  }
  const envelope = zernioWebhookEnvelopeSchema.safeParse(payload);
  if (!envelope.success) return new Response(null, { status: 400 });

  const providerEventId = deriveProviderEventId(envelope.data.id, rawBody);
  const { duplicate } = await insertWebhookEvent({
    provider: "zernio",
    providerEventId,
    payload,
  });

  // Deterministic event id: a redelivery re-sends harmlessly (Inngest's 24h
  // dedupe) while self-healing the insert-succeeded-but-send-lost window;
  // beyond 24h the job's processed_at guard no-ops. concurrencyKey serializes
  // deliveries per Zernio post so their CAS writes can't interleave.
  const zernioPostId = zernioWebhookPostId(payload);
  await inngest.send(
    zernioWebhookReceivedEvent.create(
      {
        providerEventId,
        event: envelope.data.event,
        concurrencyKey: zernioPostId
          ? `post:${zernioPostId}`
          : providerEventId,
      },
      { id: `zernio-webhook-${providerEventId}` },
    ),
  );

  log.info("zernio webhook ingested", {
    event: "webhook.zernio.ingested",
    zernioEvent: envelope.data.event,
    providerEventId,
    duplicate,
  });
  return Response.json({ received: true, duplicate });
}
