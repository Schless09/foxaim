import "server-only";
/**
 * Daily timing-signal pass over the leads the AI decided to wait on:
 *
 *  1. Work anniversaries: a waiting lead whose next work anniversary (from the
 *     start date of their current role) is within ANNIVERSARY_LEAD_DAYS, and
 *     comes before their revisit date, is woken now.
 *  2. Job changes: their profile is read again when older than
 *     REFRESH_AFTER_DAYS (Unipile within the sender's daily limit, else
 *     HarvestAPI). A new current employer is recorded and wakes them
 *     (lib/intel/profiles).
 *
 * The revisit date itself needs nothing here: the enrollment's next_action_at
 * is that date, so the scheduler brings them back on its own.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import type { Prospect } from "@/lib/db/types";
import { nextAnniversary, type Position } from "./positions";
import { refreshProfile } from "./profiles";
import { wakeWaiting } from "./wake";

export const ANNIVERSARY_LEAD_DAYS = 14;
export const REFRESH_AFTER_DAYS = 45;
export const MAX_REFRESHES_PER_RUN = 25;

type Waiting = { id: string; workspace_id: string; prospect_id: string; account_id: string | null; revisit_at: string | null };

/** Should a waiting lead be woken for this anniversary? Pure. */
export function anniversaryWakes(start: string | null, revisitAt: string | null, today: Date): { on: string; years: number } | null {
  const a = nextAnniversary(start, today);
  if (!a || a.inDays > ANNIVERSARY_LEAD_DAYS) return null;
  if (revisitAt && Date.parse(revisitAt) <= Date.parse(a.on)) return null; // they come back before it anyway
  return { on: a.on, years: a.years };
}

export async function runSignals(opts: { now?: Date; deadline?: number } = {}) {
  const admin = createAdminClient();
  const now = opts.now ?? new Date();
  const deadline = opts.deadline ?? Date.now() + 240_000;
  const { data, error } = await admin
    .from("outreach_decisions")
    .select("id, workspace_id, prospect_id, account_id, revisit_at")
    .eq("status", "waiting")
    .order("revisit_at", { ascending: true })
    .limit(2000);
  if (error) throw new Error(`waiting decisions failed: ${error.message}`);
  const waiting = (data ?? []) as Waiting[];
  const result = { waiting: waiting.length, anniversaries: 0, refreshed: 0, jobChanges: 0 };
  if (!waiting.length) return result;

  const prospectIds = [...new Set(waiting.map((w) => w.prospect_id))];
  const profiles = new Map<string, { positions: Position[]; read_at: string }>();
  for (let i = 0; i < prospectIds.length; i += 200) {
    const { data: rows } = await admin.from("prospect_profiles").select("prospect_id, positions, read_at").in("prospect_id", prospectIds.slice(i, i + 200));
    for (const r of (rows ?? []) as { prospect_id: string; positions: Position[]; read_at: string }[]) profiles.set(r.prospect_id, r);
  }

  // 1. Anniversaries.
  for (const w of waiting) {
    const current = profiles.get(w.prospect_id)?.positions?.find((p) => p.current) ?? null;
    const a = anniversaryWakes(current?.start ?? null, w.revisit_at, now);
    if (!a) continue;
    const { data: fresh } = await admin
      .from("prospect_signals")
      .upsert(
        { workspace_id: w.workspace_id, prospect_id: w.prospect_id, kind: "work_anniversary", dedupe_key: a.on, detail: { on: a.on, years: a.years, company: current?.company ?? null }, occurred_at: now.toISOString() },
        { onConflict: "prospect_id,kind,dedupe_key", ignoreDuplicates: true },
      )
      .select("id");
    if (!fresh?.length) continue;
    result.anniversaries += await wakeWaiting(w.workspace_id, w.prospect_id, "work_anniversary", now);
  }

  // 2. Re-read stale profiles of those still waiting, oldest first.
  const staleBefore = now.getTime() - REFRESH_AFTER_DAYS * 86400_000;
  const stale = waiting
    .filter((w, i, all) => all.findIndex((x) => x.prospect_id === w.prospect_id) === i)
    .filter((w) => {
      const p = profiles.get(w.prospect_id);
      return !p || Date.parse(p.read_at) < staleBefore;
    })
    .sort((a, b) => Date.parse(profiles.get(a.prospect_id)?.read_at ?? "1970-01-01") - Date.parse(profiles.get(b.prospect_id)?.read_at ?? "1970-01-01"))
    .slice(0, MAX_REFRESHES_PER_RUN);
  for (const w of stale) {
    if (Date.now() > deadline) break;
    const { data: p } = await admin.from("prospects").select("id, provider_id, public_identifier, linkedin_url, deleted_at, do_not_contact").eq("id", w.prospect_id).maybeSingle();
    const prospect = p as (Pick<Prospect, "id" | "provider_id" | "public_identifier" | "linkedin_url"> & { deleted_at: string | null; do_not_contact: boolean | null }) | null;
    if (!prospect || prospect.deleted_at || prospect.do_not_contact) continue;
    const before = profiles.get(w.prospect_id)?.read_at ?? null;
    try {
      const after = await refreshProfile({ workspaceId: w.workspace_id, prospect, accountId: w.account_id, maxAgeDays: REFRESH_AFTER_DAYS, now });
      if (after && after.read_at !== before) result.refreshed++;
    } catch (e) {
      logger.warn("signals.refresh_failed", { prospect: w.prospect_id, error: (e as Error).message });
    }
  }
  const { count } = await admin.from("outreach_decisions").select("id", { count: "exact", head: true }).eq("woken_by", "job_change").gt("woken_at", new Date(now.getTime() - 3600_000).toISOString());
  result.jobChanges = count ?? 0;
  logger.info("signals.run", result);
  return result;
}
