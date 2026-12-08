import { NextResponse, after } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env";
import { logger } from "@/lib/logger";
import { processInstantlyEvent, storeInstantlyEvent } from "@/lib/instantly/inbox";

/**
 * Instantly webhook receiver (reply_received, lead_meeting_booked). Instantly
 * sends `Authorization: Bearer <INSTANTLY_WEBHOOK_SECRET>` (set when the
 * webhook is registered, see scripts/instantly-webhooks.ts). We verify,
 * store, acknowledge, then process after the response; the sync cron retries
 * anything that didn't finish.
 */
export async function POST(request: Request) {
  const secret = env().INSTANTLY_WEBHOOK_SECRET;
  if (!secret) {
    logger.error("instantly.webhook.no_secret_configured");
    return NextResponse.json({ error: "not configured" }, { status: 503 });
  }
  const given = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    logger.warn("instantly.webhook.rejected");
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const raw = await request.text();
  if (raw.length > 512_000) return NextResponse.json({ error: "payload too large" }, { status: 413 });
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "invalid json" }, { status: 400 });
  }

  try {
    const r = await storeInstantlyEvent(raw, payload);
    if (r.id) after(() => processInstantlyEvent(r.id!));
    return NextResponse.json({ ok: true, duplicate: r.duplicate, ...(r.ignored ? { ignored: r.ignored } : {}) });
  } catch (err) {
    logger.error("instantly.webhook.store_failed", { error: (err as Error).message });
    return NextResponse.json({ error: "temporarily unavailable" }, { status: 503 }); // Instantly retries
  }
}
