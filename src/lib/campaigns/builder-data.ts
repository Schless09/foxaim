import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";

/** Number of campaign prospects with this track, status and sender. */
export type ProspectGroup = { track: string; status: string; assigned: string | null; n: number };

/** A prospect's variables, for message previews and missing-variable warnings. */
export type SampleProspect = { id: string; first_name: string | null; last_name: string | null; company: string | null; job_title: string | null; linkedin_url: string; email?: string | null; custom: Record<string, string> };

/** Prospect counts grouped by track, status and sender: a few rows instead of one per prospect. */
export async function loadProspectGroups(db: SupabaseClient, campaignId: string): Promise<ProspectGroup[]> {
  const { data, error } = await db.rpc("campaign_prospect_counts", { p_campaign: campaignId });
  if (!error) return ((data ?? []) as { track: string | null; status: string; assigned_account_id: string | null; n: number }[]).map((r) => ({ track: r.track ?? "main", status: r.status, assigned: r.assigned_account_id, n: r.n }));
  // Until the migration is applied: group the rows here (the old, slower way).
  const { data: rows } = await db.from("campaign_prospects").select("status, assigned_account_id, track").eq("campaign_id", campaignId).limit(20000);
  const groups = new Map<string, ProspectGroup>();
  for (const r of (rows ?? []) as { status: string; assigned_account_id: string | null; track: string | null }[]) {
    const key = `${r.track ?? "main"}|${r.status}|${r.assigned_account_id ?? ""}`;
    const g = groups.get(key) ?? { track: r.track ?? "main", status: r.status, assigned: r.assigned_account_id, n: 0 };
    g.n++;
    groups.set(key, g);
  }
  return [...groups.values()];
}

/** Up to `limit` of the campaign's prospects with their custom fields. The caller has already checked access. */
export async function loadProspectSample(db: SupabaseClient, campaignId: string, limit: number): Promise<SampleProspect[]> {
  const { data: cps } = await db.from("campaign_prospects").select("prospect_id").eq("campaign_id", campaignId).limit(limit);
  const ids = (cps ?? []).map((c) => c.prospect_id as string);
  if (!ids.length) return [];
  const [{ data: prospects }, { data: custom }] = await Promise.all([
    db.from("prospects").select("id, first_name, last_name, company, job_title, linkedin_url, email").in("id", ids),
    db.from("prospect_custom_fields").select("prospect_id, key, value").in("prospect_id", ids),
  ]);
  const byProspect = new Map<string, Record<string, string>>();
  for (const c of (custom ?? []) as { prospect_id: string; key: string; value: string }[]) {
    const m = byProspect.get(c.prospect_id) ?? {};
    m[c.key] = c.value;
    byProspect.set(c.prospect_id, m);
  }
  return ((prospects ?? []) as Omit<SampleProspect, "custom">[]).map((p) => ({ ...p, custom: byProspect.get(p.id) ?? {} }));
}
