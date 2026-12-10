import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";

/** Prospect counts shown for each campaign on the Campaigns list. */
export type CampaignListStats = { total: number; invited: number; connected: number; replied: number };

export const EMPTY_STATS: CampaignListStats = { total: 0, invited: 0, connected: 0, replied: 0 };

type Row = { campaign_id: string; status?: string; connection_status: string | null; replied_at: string | null };

/** Adds one enrollment to its campaign's counts. Exported for tests. */
export function tally(rows: Row[]): Map<string, CampaignListStats> {
  const out = new Map<string, CampaignListStats>();
  for (const r of rows) {
    const s = out.get(r.campaign_id) ?? { ...EMPTY_STATS };
    s.total++;
    if (r.connection_status === "pending" || r.connection_status === "connected") s.invited++;
    if (r.connection_status === "connected") s.connected++;
    if (r.replied_at) s.replied++;
    out.set(r.campaign_id, s);
  }
  return out;
}

/**
 * Counts per campaign, computed in the database (campaign_list_stats), so the
 * numbers stay right however many leads a workspace has. Fetching the rows
 * and counting here hit PostgREST's row cap and undercounted.
 */
export async function loadCampaignListStats(db: SupabaseClient, campaignIds: string[]): Promise<Map<string, CampaignListStats>> {
  if (!campaignIds.length) return new Map();
  const { data, error } = await db.rpc("campaign_list_stats", { p_campaigns: campaignIds });
  if (!error) {
    return new Map(
      ((data ?? []) as { campaign_id: string; total: number; invited: number; connected: number; replied: number }[]).map((r) => [
        r.campaign_id,
        { total: r.total, invited: r.invited, connected: r.connected, replied: r.replied },
      ]),
    );
  }
  // Until the migration is applied: count rows one campaign at a time, paging past the row cap.
  const all: Row[] = [];
  for (const id of campaignIds) {
    for (let from = 0; ; from += 1000) {
      const { data: rows } = await db.from("campaign_prospects").select("campaign_id, connection_status, replied_at").eq("campaign_id", id).order("id").range(from, from + 999);
      all.push(...((rows ?? []) as Row[]));
      if (!rows || rows.length < 1000) break;
    }
  }
  return tally(all);
}
