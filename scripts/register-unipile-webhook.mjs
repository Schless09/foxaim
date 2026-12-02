#!/usr/bin/env node
/**
 * Platform-operator script: registers ONE Unipile v2 webhook endpoint for the
 * whole application (all tenants). Needs a Unipile *service* API key (account
 * keys can't manage webhooks). Keep EVENTS in sync with SUBSCRIBED_WEBHOOK_EVENTS
 * in src/lib/unipile/types.ts (a unit test checks this). Unipile returns a signing secret: store it
 * as UNIPILE_WEBHOOK_SECRET in your deployment environment.
 *
 *   FOXAIM_UNIPILE_API_KEY=... FOXAIM_APP_URL=https://app.example.com node scripts/register-unipile-webhook.mjs
 */
const EVENTS = [
  "account.add", "account.reconnect", "account.remove", "account.locked", "account.unlocked",
  "account.status.running", "account.status.errored", "account.status.disconnected", "account.status.degraded", "account.status.partial",
  "message.new", "message.update", "message.receipt.read", "message.receipt.delivery", "chat.update", "relation.new",
  "email.new", "email.new.bounce",
];
const base = (process.env.UNIPILE_API_URL ?? "https://api.unipile.com/v2").replace(/\/+$/, "");
const key = process.env.FOXAIM_UNIPILE_API_KEY;
const app = process.env.FOXAIM_APP_URL ?? process.env.NEXT_PUBLIC_APP_URL;
if (!key || !app) {
  console.error("Set FOXAIM_UNIPILE_API_KEY and FOXAIM_APP_URL");
  process.exit(1);
}
const res = await fetch(`${base}/webhooks/endpoints/`, {
  method: "POST",
  headers: { "X-API-KEY": key, "content-type": "application/json", accept: "application/json" },
  body: JSON.stringify({ url: new URL("/api/webhooks/unipile", app).toString(), trigger_events: EVENTS, description: "Foxaim" }),
});
const body = await res.json().catch(() => ({}));
if (!res.ok) {
  console.error(`Failed (${res.status}):`, body);
  process.exit(1);
}
console.log(`Webhook endpoint created: ${body.id}`);
console.log(`\nSet this in your environment (shown once):\n\nUNIPILE_WEBHOOK_SECRET=${body.secret}\n`);
