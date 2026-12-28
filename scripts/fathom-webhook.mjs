#!/usr/bin/env node
/**
 * Registers the Fathom webhook that starts post-call scorecards, pointing at
 * <FOXAIM_APP_URL>/api/webhooks/fathom.
 *
 *   FOXAIM_APP_URL=https://gtm.recruitcha.com RECRUITCHA_FATHOM_API_KEY=... node scripts/fathom-webhook.mjs [register|delete <id>]
 *
 * "register" prints the webhook's signing secret once: save it as FATHOM_WEBHOOK_SECRET.
 * It doesn't check for an existing webhook: running it twice makes two.
 */
const API = "https://api.fathom.ai/external/v1";
const key = process.env.RECRUITCHA_FATHOM_API_KEY || process.env.FATHOM_API_KEY;
const [cmd, id] = process.argv.slice(2);
const app = process.env.FOXAIM_APP_URL;

if (!key || (cmd === "register" ? !app : cmd !== "delete" || !id)) {
  console.error("Usage: fathom-webhook.mjs register | delete <webhook id>\nSet RECRUITCHA_FATHOM_API_KEY, and FOXAIM_APP_URL to register.");
  process.exit(1);
}

const res = await fetch(cmd === "register" ? `${API}/webhooks` : `${API}/webhooks/${encodeURIComponent(id)}`, {
  method: cmd === "register" ? "POST" : "DELETE",
  headers: { "X-Api-Key": key, "Content-Type": "application/json" },
  body:
    cmd === "register"
      ? JSON.stringify({ destination_url: new URL("/api/webhooks/fathom", app).toString(), triggered_for: ["my_recordings"], include_transcript: true })
      : undefined,
});
if (!res.ok) {
  console.error(`Fathom answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
  process.exit(1);
}
if (cmd === "delete") console.log(`Deleted ${id}`);
else {
  const hook = await res.json();
  console.log(`Registered ${hook.id} -> ${hook.url}\nFATHOM_WEBHOOK_SECRET=${hook.secret}`);
}
