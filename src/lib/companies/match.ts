import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { parseHeadline } from "./headline";

/**
 * Parses the headline of every network person queued for matching (new
 * people, changed headlines, and everyone with a company after a company
 * sync) and lets network_apply_matches() pick the company. Bounded by a
 * deadline; the queue carries over to the next run.
 */
export async function matchNetworkPeople(opts: { deadline: number; batch?: number }) {
  const admin = createAdminClient();
  const batch = opts.batch ?? 500;
  let processed = 0;
  while (Date.now() < opts.deadline) {
    const { data, error } = await admin.from("network_people").select("workspace_id, provider_id, headline").eq("needs_match", true).limit(batch);
    if (error) throw new Error(`network_people read failed: ${error.message}`);
    const people = (data ?? []) as { workspace_id: string; provider_id: string; headline: string | null }[];
    if (people.length === 0) break;
    const rows = people.map((p) => {
      const h = parseHeadline(p.headline);
      return { workspace_id: p.workspace_id, provider_id: p.provider_id, headline: p.headline, title: h.title, company: h.company, past_companies: h.pastCompanies };
    });
    const { error: applyError } = await admin.rpc("network_apply_matches", { p_rows: rows });
    if (applyError) throw new Error(`network_apply_matches failed: ${applyError.message}`);
    processed += rows.length;
    if (people.length < batch) break;
  }
  return { processed };
}
