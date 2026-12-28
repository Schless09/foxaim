/**
 * Fathom webhook signature verification (https://developers.fathom.ai/webhooks).
 * Signed string: `${webhook-id}.${webhook-timestamp}.${rawBody}`, HMAC-SHA256 with the base64
 * part of the `whsec_...` secret. The header holds one or more space-separated `v1,<base64>`.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const FATHOM_MAX_SKEW_SECONDS = 300;

export function signFathomPayload(secret: string, id: string, timestamp: string, rawBody: string): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  return createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody}`).digest("base64");
}

export function verifyFathomSignature(args: { id: string | null; timestamp: string | null; signature: string | null; rawBody: string; secret: string; nowSeconds?: number }): { ok: true } | { ok: false; reason: string } {
  const { id, timestamp, signature, rawBody, secret } = args;
  if (!id || !timestamp || !signature) return { ok: false, reason: "missing_headers" };
  const now = args.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (!/^\d+$/.test(timestamp) || Math.abs(now - Number(timestamp)) > FATHOM_MAX_SKEW_SECONDS) return { ok: false, reason: "stale_timestamp" };
  const expected = Buffer.from(signFathomPayload(secret, id, timestamp, rawBody));
  const match = signature.split(" ").some((part) => {
    const given = Buffer.from(part.slice(part.indexOf(",") + 1));
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  return match ? { ok: true } : { ok: false, reason: "bad_signature" };
}
