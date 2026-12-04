/**
 * Even out a running campaign's not-yet-contacted leads across its senders.
 *
 * A lead can move only while nobody has contacted it: main track, first step,
 * never invited, no AI draft, and no job that has started, finished or failed.
 * Its queued job (still 'scheduled', waiting in the safety gate) moves with it;
 * messages are rendered from the lead's details, never the sender's, so the job
 * is the same from any account. A job the executor claims mid-move stays put,
 * and so does its lead. Leads held by a paused or unhealthy sender stay put too.
 *
 * Moves as few leads as possible (planRebalance), and a lead already connected
 * to one of the senders goes to that sender.
 *
 * Takes the service-role client: every query is scoped to the campaign.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { planRebalance, roundRobinAssign } from "./assignment";
import { findTeamConnections } from "./team-connections";

/** Job statuses that mean the lead hasn't been contacted and the job can follow it. */
const MOVABLE_JOB = new Set(["scheduled", "cancelled"]);
const BATCH = 200;

type Lead = { id: string; assigned_account_id: string | null; prospects: { provider_id: string | null; public_identifier: string | null } | null };

async function allRows<T>(page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await page(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
    if ((data ?? []).length < 1000) return out;
  }
}

export async function rebalanceLeads(
  db: SupabaseClient,
  campaign: { id: string; workspace_id: string },
  eligible: string[],
  opts: { dryRun?: boolean } = {},
): Promise<{ moved: number; before: Map<string, number>; after: Map<string, number> }> {
  const before = new Map<string, number>(eligible.map((a) => [a, 0]));
  if (eligible.length === 0) return { moved: 0, before, after: new Map(before) };
  const eligibleSet = new Set(eligible);

  const leads = await allRows<Lead>((from, to) =>
    db
      .from("campaign_prospects")
      .select("id, assigned_account_id, prospects(provider_id, public_identifier)")
      .eq("campaign_id", campaign.id)
      .eq("workspace_id", campaign.workspace_id)
      .eq("track", "main")
      .eq("current_step", 0)
      .in("status", ["pending", "unassigned", "in_progress"])
      .is("invited_at", null)
      .order("created_at")
      .order("id")
      .range(from, to) as unknown as PromiseLike<{ data: Lead[] | null; error: { message: string } | null }>,
  );
  const blocked = new Set<string>();
  const jobs = await allRows<{ campaign_prospect_id: string | null; status: string }>((from, to) =>
    db.from("sending_jobs").select("campaign_prospect_id, status").eq("campaign_id", campaign.id).not("campaign_prospect_id", "is", null).order("id").range(from, to) as never,
  );
  for (const j of jobs) if (j.campaign_prospect_id && !MOVABLE_JOB.has(j.status)) blocked.add(j.campaign_prospect_id);
  const drafts = await allRows<{ campaign_prospect_id: string | null }>((from, to) =>
    db.from("ai_drafts").select("campaign_prospect_id").eq("campaign_id", campaign.id).not("campaign_prospect_id", "is", null).order("id").range(from, to) as never,
  );
  for (const d of drafts) if (d.campaign_prospect_id) blocked.add(d.campaign_prospect_id);

  const movable = leads.filter((l) => !blocked.has(l.id) && (l.assigned_account_id === null || eligibleSet.has(l.assigned_account_id)));
  const holdings = new Map<string, string[]>(eligible.map((a) => [a, []]));
  const unassigned: string[] = [];
  for (const l of movable) (l.assigned_account_id ? holdings.get(l.assigned_account_id)! : unassigned).push(l.id);
  for (const [a, ids] of holdings) before.set(a, ids.length);

  const { release, kept } = planRebalance(holdings);
  const pool = [...release, ...unassigned];
  const after = new Map(kept);
  if (pool.length === 0) return { moved: 0, before, after: new Map(before) };

  const byId = new Map(movable.map((l) => [l.id, l]));
  let connectedTo = new Map<string, string[]>();
  let primaryAccountId: string | null = null;
  try {
    const tc = await findTeamConnections(db, campaign.workspace_id, pool.map((id) => ({ key: id, providerId: byId.get(id)?.prospects?.provider_id, publicIdentifier: byId.get(id)?.prospects?.public_identifier })));
    connectedTo = tc.matches;
    primaryAccountId = tc.primaryAccountId;
  } catch {
    // Without the lookup, leads are still split evenly; the executor checks network distance at send time.
  }
  // Every sender counts the same: the point is an even split of what's left.
  const assignment = roundRobinAssign(pool, eligible.map((accountId) => ({ accountId, eligible: true, currentLoad: kept.get(accountId) ?? 0, dailyCapacity: 1 })), connectedTo, primaryAccountId);
  const byAccount = new Map<string, string[]>();
  for (const [cp, acc] of assignment) {
    after.set(acc, (after.get(acc) ?? 0) + 1);
    if (byId.get(cp)!.assigned_account_id !== acc) byAccount.set(acc, [...(byAccount.get(acc) ?? []), cp]);
  }
  if (opts.dryRun) return { moved: [...byAccount.values()].reduce((n, ids) => n + ids.length, 0), before, after };

  let moved = 0;
  const nowIso = new Date().toISOString();
  for (const [acc, ids] of byAccount) {
    for (let i = 0; i < ids.length; i += BATCH) {
      const batch = ids.slice(i, i + BATCH);
      // Move queued jobs first. One the executor claimed meanwhile is no longer
      // 'scheduled', so it isn't moved, and its lead stays with its sender.
      await db.from("sending_jobs").update({ account_id: acc }).in("campaign_prospect_id", batch).in("status", [...MOVABLE_JOB]);
      const { data: started } = await db.from("sending_jobs").select("campaign_prospect_id").in("campaign_prospect_id", batch).not("status", "in", `(${[...MOVABLE_JOB].join(",")})`);
      const skip = new Set((started ?? []).map((s) => s.campaign_prospect_id as string));
      const go = batch.filter((id) => !skip.has(id));
      if (go.length === 0) continue;
      const { data } = await db
        .from("campaign_prospects")
        .update({ assigned_account_id: acc })
        .in("id", go)
        .eq("current_step", 0)
        .in("status", ["pending", "unassigned", "in_progress"])
        .is("invited_at", null)
        .select("id");
      moved += data?.length ?? 0;
      await db.from("campaign_prospects").update({ status: "pending", next_action_at: nowIso, last_error: null }).in("id", go).eq("status", "unassigned");
      // The scheduler may have queued a job for one of these in the same instant.
      if (data?.length) await db.from("sending_jobs").update({ account_id: acc }).in("campaign_prospect_id", data.map((d) => d.id)).eq("status", "scheduled").neq("account_id", acc);
    }
  }
  return { moved, before, after };
}
