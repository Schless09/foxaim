import "server-only";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { env } from "@/lib/env";
import { UserFacingError } from "@/lib/actions";

/**
 * Encrypts third-party credentials (e.g. a workspace's Atlas API key) before
 * they're stored. AES-256-GCM with a key derived from APP_SECRET, so changing
 * APP_SECRET means reconnecting those integrations.
 */
function key(purpose: string) {
  const secret = env().APP_SECRET;
  if (!secret) throw new UserFacingError("APP_SECRET must be set on the server before connecting integrations");
  return Buffer.from(hkdfSync("sha256", secret, "foxaim.secrets", purpose, 32));
}

export function encryptSecret(plain: string, purpose: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(purpose), iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), body.toString("base64")].join(":");
}

export function decryptSecret(stored: string, purpose: string): string {
  const [v, iv, tag, body] = stored.split(":");
  if (v !== "v1" || !iv || !tag || body === undefined) throw new Error("Unrecognized secret format");
  const decipher = createDecipheriv("aes-256-gcm", key(purpose), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(body, "base64")), decipher.final()]).toString("utf8");
}

/** "…a1b2" for showing which key is saved. */
export function secretHint(plain: string) {
  return plain.length > 8 ? `…${plain.slice(-4)}` : "…";
}
