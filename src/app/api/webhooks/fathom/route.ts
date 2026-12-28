import { NextResponse, after } from "next/server";
import { logger } from "@/lib/logger";
import { fathomWebhookSecret } from "@/lib/fathom/webhook";
import { verifyFathomSignature } from "@/lib/fathom/webhook-signature";
import type { FathomMeeting } from "@/lib/fathom/client";
import { callFromMeeting, saveCall, scorecardRecruiter, sendCard } from "@/lib/scorecards/flow";

/**
 * Fathom webhook receiver: a call finished processing. The call is saved once (Fathom retries
 * reuse the recording), then the recruiter gets a scorecard card in Slack after the response.
 * The hourly sweep registers the webhook (lib/fathom/webhook.ts) and covers missed deliveries.
 */
export async function POST(request: Request) {
  let secret: string | null;
  try {
    secret = await fathomWebhookSecret();
  } catch (err) {
    logger.error("fathom.webhook.secret_unreadable", { error: (err as Error).message });
    return NextResponse.json({ error: "temporarily unavailable" }, { status: 503 }); // Fathom retries
  }
  if (!secret) {
    logger.error("fathom.webhook.no_secret_configured");
    return NextResponse.json({ error: "not configured" }, { status: 503 });
  }
  const raw = await request.text();
  if (raw.length > 4_000_000) return NextResponse.json({ error: "payload too large" }, { status: 413 });
  const h = request.headers;
  const v = verifyFathomSignature({ id: h.get("webhook-id"), timestamp: h.get("webhook-timestamp"), signature: h.get("webhook-signature"), rawBody: raw, secret });
  if (!v.ok) {
    logger.warn("fathom.webhook.rejected", { reason: v.reason });
    return NextResponse.json({ error: "invalid signature" }, { status: 401 });
  }
  if (!scorecardRecruiter()) return NextResponse.json({ ok: true, ignored: "scorecards are off" });

  let call: ReturnType<typeof callFromMeeting>;
  try {
    const m = JSON.parse(raw) as FathomMeeting;
    call = callFromMeeting({ ...m, calendar_invitees: m.calendar_invitees ?? [] });
  } catch {
    return NextResponse.json({ error: "invalid payload" }, { status: 400 });
  }
  if (!call) return NextResponse.json({ ok: true, ignored: "no outside participant" });

  try {
    const row = await saveCall(call);
    if (row) after(() => sendCard(row).catch((e) => logger.warn("scorecard.card_failed", { id: row.id, error: (e as Error).message })));
    return NextResponse.json({ ok: true, duplicate: !row });
  } catch (err) {
    logger.error("fathom.webhook.store_failed", { error: (err as Error).message });
    return NextResponse.json({ error: "temporarily unavailable" }, { status: 503 }); // Fathom retries
  }
}
