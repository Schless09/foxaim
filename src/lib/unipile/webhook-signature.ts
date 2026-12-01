/**
 * Unipile v2 webhook signature verification.
 * Header: `unipile-signature: t=<unix seconds>,v0=<hex HMAC-SHA256>`
 * Signed string: `${t}.${rawBody}` with the endpoint secret.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const SIGNATURE_HEADER = "unipile-signature";
export const MAX_SKEW_SECONDS = 300;

export type VerifyResult = { ok: true } | { ok: false; reason: "missing" | "malformed" | "stale" | "mismatch" };

export function signPayload(secret: string, rawBody: string, timestamp: number): string {
  const v0 = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  return `t=${timestamp},v0=${v0}`;
}

export function verifyUnipileSignature(args: {
  header: string | null;
  rawBody: string;
  secret: string;
  nowSeconds?: number;
}): VerifyResult {
  if (!args.header) return { ok: false, reason: "missing" };
  const parts = Object.fromEntries(
    args.header.split(",").map((p) => {
      const i = p.indexOf("=");
      return i === -1 ? [p.trim(), ""] : [p.slice(0, i).trim(), p.slice(i + 1).trim()];
    }),
  );
  const t = Number(parts.t);
  const v0 = parts.v0;
  if (!Number.isInteger(t) || !v0 || !/^[0-9a-f]+$/i.test(v0)) return { ok: false, reason: "malformed" };

  const now = args.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - t) > MAX_SKEW_SECONDS) return { ok: false, reason: "stale" };

  const expected = createHmac("sha256", args.secret).update(`${t}.${args.rawBody}`).digest();
  const given = Buffer.from(v0, "hex");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: "mismatch" };
  return { ok: true };
}
