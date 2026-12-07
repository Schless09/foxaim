#!/usr/bin/env node
/**
 * Loads a team-network list into a workspace: a CSV with one row per lead, a
 * `url` column (the lead's LinkedIn profile) and a `connected_with` column
 * (the profile URLs of the teammates connected to them, comma-separated).
 *
 * The list REPLACES the workspace's previous list. While a workspace has a
 * list, the app reads no connection lists from LinkedIn: each teammate's
 * account gets the list's people as soon as it is connected, and people not on
 * the list (and not prospects) are removed from the Network page. See
 * supabase/migrations/20261210000001_network_list.sql.
 *
 *   FOXAIM_SUPABASE_URL=https://<ref>.supabase.co FOXAIM_SUPABASE_SERVICE_ROLE_KEY=... \
 *     node scripts/import-network-list.mjs --workspace "<workspace name or id>" --file leads.csv [--dry-run]
 *
 * --dry-run reads the file and reports what would happen, writing nothing.
 */
import { createReadStream } from "node:fs";
import Papa from "papaparse";
import { createClient } from "@supabase/supabase-js";

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const file = arg("--file");
const workspaceArg = arg("--workspace");
const dryRun = args.includes("--dry-run");
const url = process.env.FOXAIM_SUPABASE_URL;
const key = process.env.FOXAIM_SUPABASE_SERVICE_ROLE_KEY;
if (!file || !workspaceArg || !url || !key) {
  console.error("Usage: FOXAIM_SUPABASE_URL=... FOXAIM_SUPABASE_SERVICE_ROLE_KEY=... node scripts/import-network-list.mjs --workspace <name or id> --file <csv> [--dry-run]");
  process.exit(1);
}

/** Lowercased public identifier from a LinkedIn profile URL (same rules as the app). */
function publicIdentifier(profileUrl) {
  const m = /linkedin\.com\/in\/([^/?#\s]+)/i.exec(String(profileUrl ?? "").trim());
  if (!m) return null;
  let id = m[1];
  try {
    id = decodeURIComponent(id);
  } catch {
    /* keep as is */
  }
  id = id.trim().toLowerCase();
  return id || null;
}

const clean = (v, max = 500) => {
  const s = typeof v === "string" ? v.trim() : "";
  return s ? s.slice(0, max) : null;
};

const db = createClient(url, key, { auth: { persistSession: false } });
const isUuid = /^[0-9a-f-]{36}$/i.test(workspaceArg);
const { data: wsRows, error: wsError } = isUuid
  ? await db.from("workspaces").select("id, name").eq("id", workspaceArg).is("deleted_at", null)
  : await db.from("workspaces").select("id, name").eq("name", workspaceArg).is("deleted_at", null);
if (wsError) throw new Error(wsError.message);
if (wsRows?.length !== 1) {
  console.error(wsRows?.length ? `More than one workspace is named "${workspaceArg}": pass its id.` : `No workspace "${workspaceArg}".`);
  process.exit(1);
}
const workspace = wsRows[0];

// Read the CSV (streamed: exports can be 100+ MB because of experience/about text).
const rows = new Map(); // `${person}|${teammate}` -> row
let leads = 0;
let skipped = 0;
await new Promise((resolve, reject) => {
  Papa.parse(createReadStream(file), {
    header: true,
    skipEmptyLines: true,
    step: ({ data: r }) => {
      leads++;
      const person = publicIdentifier(r.url);
      const teammates = [...new Set(String(r.connected_with ?? "").split(",").map(publicIdentifier).filter(Boolean))];
      if (!person || teammates.length === 0) {
        skipped++;
        return;
      }
      const first = clean(r.first_name, 100);
      const last = clean(r.last_name, 100);
      for (const teammate of teammates) {
        rows.set(`${person}|${teammate}`, {
          workspace_id: workspace.id,
          public_identifier: person,
          teammate_public_identifier: teammate,
          first_name: first,
          last_name: last,
          display_name: clean(r.full_name, 200) ?? ([first, last].filter(Boolean).join(" ") || null),
          headline: clean(r.occupation, 500),
          profile_url: `https://www.linkedin.com/in/${person}`,
          location: clean(r.location, 200),
          company_name: clean(r.current_company, 200) ?? clean(r.company, 200),
          title: clean(r.current_title, 200) ?? clean(r.position, 200),
        });
      }
    },
    complete: resolve,
    error: reject,
  });
});

const perTeammate = new Map();
for (const r of rows.values()) perTeammate.set(r.teammate_public_identifier, (perTeammate.get(r.teammate_public_identifier) ?? 0) + 1);
const { data: accounts, error: accError } = await db.from("linkedin_accounts").select("id, display_name, public_identifier").eq("workspace_id", workspace.id).is("deleted_at", null);
if (accError) throw new Error(accError.message);
const accountFor = new Map((accounts ?? []).filter((a) => a.public_identifier).map((a) => [a.public_identifier.toLowerCase(), a]));

console.log(`Workspace: ${workspace.name} (${workspace.id})`);
console.log(`Leads in file: ${leads} (${skipped} skipped: no profile URL or no teammate)`);
console.log(`People: ${new Set([...rows.values()].map((r) => r.public_identifier)).size}, teammate links: ${rows.size}`);
console.log("Teammates (connections on the list, and whether their LinkedIn account is connected in the app yet):");
for (const [t, n] of [...perTeammate].sort((a, b) => b[1] - a[1])) {
  const acc = accountFor.get(t);
  console.log(`  ${String(n).padStart(6)}  ${t}  ${acc ? `connected as ${acc.display_name ?? acc.id}` : "not connected yet (gets the list when they connect)"}`);
}
if (dryRun) {
  console.log("Dry run: nothing written.");
  process.exit(0);
}

const { error: delError } = await db.from("network_list").delete().eq("workspace_id", workspace.id);
if (delError) throw new Error(`clearing the old list failed: ${delError.message}`);
const all = [...rows.values()];
for (let i = 0; i < all.length; i += 1000) {
  const { error } = await db.from("network_list").insert(all.slice(i, i + 1000));
  if (error) throw new Error(`insert failed at row ${i}: ${error.message}`);
  process.stdout.write(`\rSaved ${Math.min(i + 1000, all.length)} / ${all.length}`);
}
console.log("");

// Applied one account at a time so each call stays well inside the statement timeout.
const total = { added: 0, removed: 0 };
for (const a of accounts ?? []) {
  const { data, error } = await db.rpc("network_list_apply", { p_ws: workspace.id, p_account: a.id });
  if (error) throw new Error(`applying the list to ${a.display_name ?? a.id} failed: ${error.message}`);
  total.added += data?.added ?? 0;
  total.removed += data?.removed ?? 0;
  console.log(`  ${a.display_name ?? a.id}: +${data?.added ?? 0} from the list, -${data?.removed ?? 0} not on the list`);
}
console.log(`Done. Added ${total.added} connections from the list and removed ${total.removed} that are not on it.`);
