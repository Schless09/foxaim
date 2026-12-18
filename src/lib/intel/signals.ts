import "server-only";
/**
 * Daily timing-signal pass over the people RecruiterBrain is waiting on (waiting
 * campaign decisions and planned reply follow-ups):
 *
 *  1. Work anniversaries: a waiting lead whose next work anniversary (from the
 *     start date of their current role) is within ANNIVERSARY_LEAD_DAYS, and
 *     comes before their revisit date, is woken now.
 *  2. Job changes: their profile is read again when older than
 *     REFRESH_AFTER_DAYS (Unipile within the sender's daily limit, else
 *     HarvestAPI). A new current employer is recorded and wakes them
 *     (lib/intel/profiles).
 *
 *  3. Company news: each waiting lead's current employer gets a company brief
 *     (lib/intel/company; a web search when the stored one is older than 30
 *     days, up to MAX_COMPANY_RESEARCH_PER_RUN companies). A raise, layoffs,
 *     an acquisition or a leadership change dated after the AI decided to
 *     wait wakes the lead, with the news as a signal in its context.
 *  4. Layoffs: a tech layoff at a waiting lead's current employer in the
 *     layoff tracker (lib/layoffs, WARN notices and layoffs.fyi), announced
 *     after the AI decided to wait, wakes the lead with a 'layoff' signal.
 *
 * Each wakes the person in every workspace (lib/intel/wake): waiting campaign
 * decisions and planned reply follow-ups.
 *
 * The revisit date itself needs nothing here: the enrollment's next_action_at
 * is that date, so the scheduler brings them back on its own.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import type { Prospect } from "@/lib/db/types";
import { employerKey, nextAnniversary, profileFacts, type Position } from "./positions";
import { BRIEF_MAX_AGE_DAYS, getCompanyBrief } from "./company";
import { newsKey, newsSince } from "./company-brief";
import { refreshProfile } from "./profiles";
import { wakePerson } from "./wake";
import { layoffWakes } from "@/lib/layoffs/wakes";

export const ANNIVERSARY_LEAD_DAYS = 14;
const woken = (w: { decisions: number; followUps: number }) => w.decisions + w.followUps;
export const REFRESH_AFTER_DAYS = 45;
export const MAX_REFRESHES_PER_RUN = 25;
export const MAX_COMPANY_RESEARCH_PER_RUN = 15;

type Waiting = { id: string; workspace_id: string; prospect_id: string; account_id: string | null; revisit_at: string | null; created_at: string };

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
    .select("id, workspace_id, prospect_id, account_id, revisit_at, created_at")
    .eq("status", "waiting")
    .order("revisit_at", { ascending: true })
    .limit(2000);
  if (error) throw new Error(`waiting decisions failed: ${error.message}`);
  // Planned reply follow-ups are waits too: the same signals bring them forward.
  const { data: plans, error: planErr } = await admin
    .from("reply_plans")
    .select("id, workspace_id, prospect_id, account_id, next_at, created_at")
    .eq("status", "scheduled")
    .order("next_at", { ascending: true })
    .limit(2000);
  if (planErr) throw new Error(`planned follow-ups failed: ${planErr.message}`);
  const waiting = [
    ...((data ?? []) as Waiting[]),
    ...((plans ?? []) as (Omit<Waiting, "revisit_at"> & { next_at: string | null })[]).map(({ next_at, ...p }) => ({ ...p, revisit_at: next_at })),
  ];
  const result = { waiting: waiting.length, anniversaries: 0, refreshed: 0, jobChanges: 0, companies: 0, companyNews: 0, layoffs: 0 };
  if (!waiting.length) return result;

  const prospectIds = [...new Set(waiting.map((w) => w.prospect_id))];
  const profiles = new Map<string, { positions: Position[]; read_at: string }>();
  for (let i = 0; i < prospectIds.length; i += 200) {
    const { data: rows } = await admin.from("prospect_profiles").select("prospect_id, positions, read_at").in("prospect_id", prospectIds.slice(i, i + 200));
    for (const r of (rows ?? []) as { prospect_id: string; positions: Position[]; read_at: string }[]) profiles.set(r.prospect_id, r);
  }

  // 1. Anniversaries.
  for (const w of waiting) {
    const facts = profileFacts(profiles.get(w.prospect_id)?.positions ?? [], now);
    const a = anniversaryWakes(facts.companySince ?? facts.current?.start ?? null, w.revisit_at, now);
    if (!a) continue;
    const { data: fresh } = await admin
      .from("prospect_signals")
      .upsert(
        { workspace_id: w.workspace_id, prospect_id: w.prospect_id, kind: "work_anniversary", dedupe_key: a.on, detail: { on: a.on, years: a.years, company: facts.current?.company ?? null }, occurred_at: now.toISOString() },
        { onConflict: "prospect_id,kind,dedupe_key", ignoreDuplicates: true },
      )
      .select("id");
    if (!fresh?.length) continue;
    result.anniversaries += woken(await wakePerson(w.prospect_id, "work_anniversary", { now }));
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
  // 3. Company news.
  try {
    Object.assign(result, await companyNewsWakes(waiting, profiles, now, deadline));
  } catch (e) {
    logger.warn("signals.company_news_failed", { error: (e as Error).message });
  }
  // 4. Layoffs at their employer.
  try {
    Object.assign(result, await layoffWakes(waiting, profiles, now));
  } catch (e) {
    logger.warn("signals.layoffs_failed", { error: (e as Error).message });
  }

  const { count } = await admin.from("outreach_decisions").select("id", { count: "exact", head: true }).eq("woken_by", "job_change").gt("woken_at", new Date(now.getTime() - 3600_000).toISOString());
  result.jobChanges = count ?? 0;
  logger.info("signals.run", result);
  return result;
}

/** Wakes waiting leads whose company had notable news since the AI decided to wait. */
async function companyNewsWakes(waiting: Waiting[], profiles: Map<string, { positions: Position[] }>, now: Date, deadline: number) {
  const admin = createAdminClient();
  const byCompany = new Map<string, { position: Position; leads: Waiting[] }>();
  for (const w of waiting) {
    const current = profiles.get(w.prospect_id)?.positions?.find((p) => p.current) ?? null;
    const key = employerKey(current);
    if (!current?.company || !key) continue;
    const g = byCompany.get(key) ?? { position: current, leads: [] };
    if (!g.leads.some((x) => x.prospect_id === w.prospect_id)) g.leads.push(w);
    byCompany.set(key, g);
  }
  const keys = [...byCompany.keys()];
  const researched = new Map<string, string>();
  for (let i = 0; i < keys.length; i += 200) {
    const { data } = await admin.from("company_briefs").select("company_key, researched_at").in("company_key", keys.slice(i, i + 200));
    for (const r of (data ?? []) as { company_key: string; researched_at: string }[]) researched.set(r.company_key, r.researched_at);
  }
  // Missing or oldest briefs are researched first; the rest use what's stored.
  const staleBefore = now.getTime() - BRIEF_MAX_AGE_DAYS * 86400_000;
  keys.sort((a, b) => Date.parse(researched.get(a) ?? "1970-01-01") - Date.parse(researched.get(b) ?? "1970-01-01"));
  let researchLeft = MAX_COMPANY_RESEARCH_PER_RUN;
  const out = { companies: 0, companyNews: 0 };
  for (const key of keys) {
    if (Date.now() > deadline) break;
    const { position, leads } = byCompany.get(key)!;
    const stale = !researched.has(key) || Date.parse(researched.get(key)!) < staleBefore;
    const research = stale && researchLeft > 0;
    if (research) researchLeft--;
    const { brief } = await getCompanyBrief({ position, research, now });
    if (research) out.companies++;
    if (!brief) continue;
    for (const w of leads) {
      for (const n of newsSince(brief, w.created_at, now)) {
        const { data: fresh } = await admin
          .from("prospect_signals")
          .upsert(
            { workspace_id: w.workspace_id, prospect_id: w.prospect_id, kind: "company_news", dedupe_key: newsKey(n), detail: { company: brief.name, kind: n.kind, headline: n.headline, date: n.date, url: n.url }, occurred_at: now.toISOString() },
            { onConflict: "prospect_id,kind,dedupe_key", ignoreDuplicates: true },
          )
          .select("id");
        if (!fresh?.length) continue;
        out.companyNews += woken(await wakePerson(w.prospect_id, "company_news", { now }));
      }
    }
  }
  return out;
}
