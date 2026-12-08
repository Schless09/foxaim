#!/usr/bin/env node
/**
 * Platform-operator script: registers foxaim's Instantly webhooks (reply_received
 * and lead_meeting_booked) on each Instantly key, pointing at
 * <FOXAIM_APP_URL>/api/webhooks/instantly with the shared secret header.
 *
 *   FOXAIM_APP_URL=https://gtm.recruitcha.com INSTANTLY_WEBHOOK_SECRET=... \
 *   INSTANTLY_API_KEY=... INSTANTLY_HEALTHLEAP_API_KEY=... node scripts/instantly-webhooks.mjs [list|register|delete <id> --key <ENV>]
 *
 * "list" (default) shows every webhook on every key; "register" adds ours where
 * missing (idempotent); "delete" removes one webhook by id on the named key.
 */
const API = "https://api.instantly.ai/api/v2";
const EVENTS = ["reply_received", "lead_meeting_booked"];
const keys = Object.keys(process.env).filter((k) => /^INSTANTLY[A-Z0-9_]*_API_KEY$/.test(k) && process.env[k]?.trim()).sort();
const app = process.env.FOXAIM_APP_URL ?? process.env.NEXT_PUBLIC_APP_URL;
const [cmd = "list", ...rest] = process.argv.slice(2);

async function call(keyEnv, method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${process.env[keyEnv].trim()}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${keyEnv} ${method} ${path} failed (${res.status}): ${JSON.stringify(json).slice(0, 300)}`);
  return json;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!keys.length) {
  console.error("No INSTANTLY*_API_KEY variables set");
  process.exit(1);
}

if (cmd === "delete") {
  const id = rest[0];
  const keyEnv = rest[rest.indexOf("--key") + 1];
  if (!id || !keys.includes(keyEnv)) {
    console.error("Usage: delete <webhook id> --key <INSTANTLY..._API_KEY>");
    process.exit(1);
  }
  await call(keyEnv, "DELETE", `/webhooks/${encodeURIComponent(id)}`);
  console.log(`Deleted ${id} on ${keyEnv}`);
  process.exit(0);
}

const target = app ? new URL("/api/webhooks/instantly", app).toString() : null;
for (const keyEnv of keys) {
  const list = await call(keyEnv, "GET", "/webhooks?limit=100");
  const hooks = list.items ?? [];
  console.log(`\n${keyEnv}: ${hooks.length} webhook(s)`);
  for (const h of hooks) console.log(`  ${h.id}  ${h.event_type}  ${h.target_hook_url}${h.target_hook_url === target ? "  (foxaim)" : ""}`);
  if (cmd !== "register") continue;
  if (!target || !process.env.INSTANTLY_WEBHOOK_SECRET) {
    console.error("Set FOXAIM_APP_URL and INSTANTLY_WEBHOOK_SECRET to register");
    process.exit(1);
  }
  for (const event of EVENTS) {
    if (hooks.some((h) => h.target_hook_url === target && h.event_type === event)) {
      console.log(`  ${event}: already registered`);
      continue;
    }
    await sleep(3500); // Instantly allows about 20 requests a minute
    const h = await call(keyEnv, "POST", "/webhooks", {
      name: `foxaim ${event}`,
      target_hook_url: target,
      event_type: event,
      headers: { Authorization: `Bearer ${process.env.INSTANTLY_WEBHOOK_SECRET}` },
    });
    console.log(`  ${event}: registered ${h.id}`);
  }
  await sleep(3500);
}
