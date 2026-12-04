/**
 * Verifies a request from Slack (interactivity): "v0=" + HMAC-SHA256 of
 * "v0:{timestamp}:{raw body}" with the app's signing secret, and a timestamp
 * within 5 minutes (no replays). https://api.slack.com/authentication/verifying-requests-from-slack
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifySlackSignature(args: { rawBody: string; timestamp: string | null; signature: string | null; secret: string; now?: number }): { ok: true } | { ok: false; reason: string } {
  const { rawBody, timestamp, signature, secret } = args;
  if (!timestamp || !signature) return { ok: false, reason: "missing_headers" };
  const ts = Number(timestamp);
  const now = Math.floor((args.now ?? Date.now()) / 1000);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > 300) return { ok: false, reason: "stale_timestamp" };
  const expected = "v0=" + createHmac("sha256", secret).update(`v0:${timestamp}:${rawBody}`).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: "bad_signature" };
  return { ok: true };
}
