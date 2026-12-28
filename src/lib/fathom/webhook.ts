import "server-only";
/**
 * FoxAim's own Fathom webhook, which starts post-call scorecards. Fathom shows a webhook's signing
 * secret only once, when it's created, so FoxAim registers the webhook itself and keeps the secret
 * encrypted. FATHOM_WEBHOOK_SECRET, when set, wins: the webhook was then registered by hand.
 */
import { appUrl, env } from "@/lib/env";
import { logger } from "@/lib/logger";
import { decryptSecret, encryptSecret } from "@/lib/secrets";
import { createAdminClient } from "@/lib/supabase/admin";
import { FathomClient } from "./client";

const PURPOSE = "fathom-webhook";
/** A claim with no secret after this long was cut off, so another run may take it over. */
const CLAIM_MINUTES = 30;

const table = () => createAdminClient().from("fathom_webhook");

/** The secret deliveries are signed with, or null when there's no webhook yet. */
export async function fathomWebhookSecret(): Promise<string | null> {
  const fromEnv = env().FATHOM_WEBHOOK_SECRET;
  if (fromEnv) return fromEnv;
  const { data, error } = await table().select("secret_encrypted").eq("singleton", true).maybeSingle();
  if (error) throw new Error(error.message);
  return data?.secret_encrypted ? decryptSecret(data.secret_encrypted as string, PURPOSE) : null;
}

/** Registers the webhook if there isn't one. Returns true when it did. */
export async function ensureFathomWebhook(now = new Date()): Promise<boolean> {
  if (await fathomWebhookSecret()) return false;
  const url = appUrl("/api/webhooks/fathom");
  const fathom = FathomClient.fromEnv();
  if (!fathom || !url.startsWith("https://")) return false;
  encryptSecret("", PURPOSE); // Throws without APP_SECRET, before anything is registered.

  // Claim first: whoever inserts the row, or takes over a claim that was cut off, registers.
  const claimed_at = now.toISOString();
  const { error } = await table().insert({ singleton: true, claimed_at });
  if (error) {
    if (error.code !== "23505") throw new Error(error.message);
    const cutOff = new Date(now.getTime() - CLAIM_MINUTES * 60_000).toISOString();
    const { data } = await table().update({ claimed_at }).eq("singleton", true).is("secret_encrypted", null).lt("claimed_at", cutOff).select("singleton").maybeSingle();
    if (!data) return false;
  }

  const hook = await fathom.createWebhook(url);
  const { data: saved, error: saveError } = await table().update({ webhook_id: hook.id, secret_encrypted: encryptSecret(hook.secret, PURPOSE) }).eq("singleton", true).is("secret_encrypted", null).select("singleton").maybeSingle();
  if (saveError || !saved) {
    // Its secret is lost, so its deliveries could never be verified.
    await fathom.deleteWebhook(hook.id);
    throw new Error(`Couldn't save the Fathom webhook: ${saveError?.message ?? "another run saved one first"}`);
  }
  logger.info("fathom.webhook.registered", { id: hook.id });
  return true;
}
