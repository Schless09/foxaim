import { NextResponse, after } from "next/server";
import { env } from "@/lib/env";
import { logger } from "@/lib/logger";
import { SIGNATURE_HEADER, verifyUnipileSignature } from "@/lib/unipile/webhook-signature";
import { ingestWebhookEvent, processWebhookEvent } from "@/lib/sync/webhooks";
import type { UnipileWebhookEvent } from "@/lib/unipile/types";

/**
 * Unipile webhook receiver. Must answer within 5 seconds: we verify, persist,
 * acknowledge, then process after the response (cron picks up anything missed).
 */
export async function POST(request: Request) {
  const raw = await request.text();
  if (raw.length > 512_000) return NextResponse.json({ error: "payload too large" }, { status: 413 });
  const e = env();

  if (e.UNIPILE_WEBHOOK_SECRET) {
    const v = verifyUnipileSignature({ header: request.headers.get(SIGNATURE_HEADER), rawBody: raw, secret: e.UNIPILE_WEBHOOK_SECRET });
    if (!v.ok) {
      logger.warn("webhook.rejected", { reason: v.reason });
      return NextResponse.json({ error: "invalid signature" }, { status: 401 });
    }
  } else if (e.UNIPILE_MODE === "live") {
    // Never accept unsigned webhooks in live mode.
    logger.error("webhook.no_secret_configured");
    return NextResponse.json({ error: "webhook secret not configured" }, { status: 503 });
  }

  let event: UnipileWebhookEvent;
  try {
    event = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "invalid json" }, { status: 400 });
  }
  if (!event || typeof event.type !== "string") return NextResponse.json({ error: "invalid event" }, { status: 400 });

  try {
    const { id, duplicate } = await ingestWebhookEvent(event);
    if (id && !duplicate) after(() => processWebhookEvent(id));
    return NextResponse.json({ ok: true, duplicate });
  } catch (err) {
    logger.error("webhook.ingest_failed", { type: event.type, error: (err as Error).message });
    // 5xx makes Unipile retry delivery.
    return NextResponse.json({ error: "temporarily unavailable" }, { status: 503 });
  }
}
