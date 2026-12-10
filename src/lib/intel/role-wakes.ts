import "server-only";
/**
 * Event-driven waits: "a new role may fit them". When a campaign launches,
 * RecruiterBrain screens the people it's waiting on, in every workspace of the
 * company, for ones the role could fit (lib/ai/role-screen).
 *
 * - Someone waiting in the campaign's own workspace: a matching_role signal,
 *   an activity, and their waits there are woken, so RecruiterBrain decides
 *   again with the new role in their context. Adding them to the new campaign
 *   stays a person's call.
 * - Someone waiting in another workspace: client workspaces never learn about
 *   each other's roles or relationships, so only the company's owners and
 *   admins (Andy and Drew) get a note. Nothing is woken there.
 *
 * Nothing is ever sent by a wake. Runs from the daily signals cron.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { recordActivity, notifyWorkspace } from "@/lib/audit";
import { screenForRole } from "@/lib/ai/role-screen";
import { wakePerson } from "./wake";

/** Campaigns screened per run (each is a model call). */
const CAMPAIGNS_PER_RUN = 5;
/** Candidates offered per campaign: the most recent waits. */
const MAX_CANDIDATES = 150;
/** Campaigns launched longer ago than this aren't screened (e.g. those running before this existed). */
const FRESH_DAYS = 14;

type Campaign = { id: string; workspace_id: string; name: string; description: string | null; ai_brief: string | null; launched_at: string | null };
type Candidate = { prospectId: string; workspaceId: string; personId: string | null; title: string | null; company: string | null; headline: string | null; name: string };

export async function runRoleMatches(opts: { now?: Date; deadline?: number } = {}): Promise<{ campaigns: number; matches: number; woken: number }> {
  const admin = createAdminClient();
  const now = opts.now ?? new Date();
  const deadline = opts.deadline ?? Date.now() + 60_000;
  const out = { campaigns: 0, matches: 0, woken: 0 };
  const { data } = await admin
    .from("campaigns")
    .select("id, workspace_id, name, description, ai_brief, launched_at")
    .eq("status", "active")
    .is("brain_matched_at", null)
    .is("deleted_at", null)
    .order("launched_at", { ascending: false })
    .limit(50);
  const fresh = now.getTime() - FRESH_DAYS * 86400_000;
  let screened = 0;
  for (const c of (data ?? []) as Campaign[]) {
    if (!c.launched_at || Date.parse(c.launched_at) < fresh) {
      await admin.from("campaigns").update({ brain_matched_at: now.toISOString() }).eq("id", c.id);
      continue;
    }
    if (screened >= CAMPAIGNS_PER_RUN || Date.now() > deadline) break;
    screened++;
    const r = await matchCampaign(c, now).catch((e) => {
      logger.warn("role_wakes.failed", { campaign: c.id, error: (e as Error).message });
      return null;
    });
    if (!r) continue; // tried again next run
    await admin.from("campaigns").update({ brain_matched_at: now.toISOString() }).eq("id", c.id);
    out.campaigns++;
    out.matches += r.matches;
    out.woken += r.woken;
  }
  if (out.campaigns) logger.info("role_wakes.run", out);
  return out;
}

async function matchCampaign(c: Campaign, now: Date): Promise<{ matches: number; woken: number } | null> {
  const admin = createAdminClient();
  const candidates = await candidatesFor(c);
  if (!candidates.length) return { matches: 0, woken: 0 };
  const byId = new Map(candidates.map((x) => [x.prospectId, x]));
  const matches = await screenForRole({
    role: { name: c.name, description: c.description, brief: c.ai_brief },
    candidates: candidates.map((x) => ({ id: x.prospectId, title: x.title, company: x.company, headline: x.headline })),
  });
  if (!matches) return null;
  let woken = 0;
  const here: string[] = [];
  const elsewhere = new Map<string, string[]>();
  for (const m of matches) {
    const x = byId.get(m.id)!;
    if (x.workspaceId === c.workspace_id) {
      const { data: fresh } = await admin
        .from("prospect_signals")
        .upsert(
          { workspace_id: x.workspaceId, prospect_id: x.prospectId, kind: "matching_role", dedupe_key: c.id, detail: { campaign_id: c.id, campaign: c.name, why: m.why }, occurred_at: now.toISOString() },
          { onConflict: "prospect_id,kind,dedupe_key", ignoreDuplicates: true },
        )
        .select("id");
      if (!fresh?.length) continue;
      const w = await wakePerson(x.prospectId, "matching_role", { now, workspaceId: x.workspaceId });
      woken += w.decisions + w.followUps;
      await recordActivity({ workspaceId: x.workspaceId, kind: "matching_role", title: `RecruiterBrain: ${x.name} may fit ${c.name}. ${m.why}`.slice(0, 300), campaignId: c.id, prospectId: x.prospectId });
      here.push(x.name);
    } else {
      elsewhere.set(x.workspaceId, [...(elsewhere.get(x.workspaceId) ?? []), x.name]);
    }
  }
  if (here.length) {
    await notifyWorkspace(c.workspace_id, {
      kind: "matching_role",
      title: `${here.length} ${here.length === 1 ? "person" : "people"} RecruiterBrain is waiting on may fit ${c.name}`,
      body: `${names(here)}. RecruiterBrain will look at them again; add them to the campaign if you agree.`,
      link: `/campaigns/${c.id}`,
    });
  }
  if (elsewhere.size) await notifyCompanyAdmins(c, elsewhere);
  return { matches: here.length + [...elsewhere.values()].reduce((n, l) => n + l.length, 0), woken };
}

const names = (list: string[]) => (list.length <= 5 ? list.join(", ") : `${list.slice(0, 5).join(", ")} and ${list.length - 5} more`);

/** People RecruiterBrain is waiting on, anywhere in the company, not already in this campaign. */
async function candidatesFor(c: Campaign): Promise<Candidate[]> {
  const admin = createAdminClient();
  const { data: ws } = await admin.from("workspaces").select("company_id").eq("id", c.workspace_id).single();
  const { data: wss } = await admin.from("workspaces").select("id").eq("company_id", ws!.company_id);
  const workspaceIds = (wss ?? []).map((w) => w.id as string);
  const [{ data: waits }, { data: plans }] = await Promise.all([
    admin.from("outreach_decisions").select("prospect_id, created_at").in("workspace_id", workspaceIds).eq("status", "waiting").order("created_at", { ascending: false }).limit(MAX_CANDIDATES),
    admin.from("reply_plans").select("prospect_id, created_at").in("workspace_id", workspaceIds).eq("status", "scheduled").order("created_at", { ascending: false }).limit(MAX_CANDIDATES),
  ]);
  const ids = [...new Set([...(waits ?? []), ...(plans ?? [])].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).map((r) => r.prospect_id as string))].slice(0, MAX_CANDIDATES);
  if (!ids.length) return [];
  const { data: rows } = await admin.from("prospects").select("id, workspace_id, person_id, first_name, last_name, job_title, company, headline, do_not_contact, deleted_at").in("id", ids);
  const { data: enrolled } = await admin.from("campaign_prospects").select("prospect_id").eq("campaign_id", c.id);
  const enrolledIds = (enrolled ?? []).map((e) => e.prospect_id as string);
  const { data: enrolledPeople } = enrolledIds.length ? await admin.from("prospects").select("person_id").in("id", enrolledIds) : { data: [] };
  const taken = new Set([...enrolledIds, ...(enrolledPeople ?? []).map((p) => p.person_id as string | null).filter(Boolean)] as string[]);
  const seen = new Set<string>();
  const out: Candidate[] = [];
  // The campaign's own workspace first, so a person waiting there is matched there.
  const sorted = [...(rows ?? [])].sort((a, b) => Number(b.workspace_id === c.workspace_id) - Number(a.workspace_id === c.workspace_id));
  for (const p of sorted) {
    if (p.do_not_contact || p.deleted_at || taken.has(p.id as string) || (p.person_id && taken.has(p.person_id as string))) continue;
    const key = (p.person_id as string | null) ?? (p.id as string);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      prospectId: p.id as string, workspaceId: p.workspace_id as string, personId: (p.person_id as string | null) ?? null,
      title: (p.job_title as string | null) ?? null, company: (p.company as string | null) ?? null, headline: (p.headline as string | null) ?? null,
      name: [p.first_name, p.last_name].filter(Boolean).join(" ") || "A prospect",
    });
  }
  return out;
}

/** Matches waiting in other workspaces: only the company's owners and admins hear about them. */
async function notifyCompanyAdmins(c: Campaign, elsewhere: Map<string, string[]>) {
  const admin = createAdminClient();
  const { data: ws } = await admin.from("workspaces").select("company_id").eq("id", c.workspace_id).single();
  const { data: members } = await admin.from("company_members").select("user_id").eq("company_id", ws!.company_id).in("role", ["owner", "admin"]);
  const { data: wsNames } = await admin.from("workspaces").select("id, name").in("id", [...elsewhere.keys()]);
  const nameOf = new Map((wsNames ?? []).map((w) => [w.id as string, w.name as string]));
  const body = [...elsewhere].map(([id, list]) => `${nameOf.get(id) ?? "Another workspace"}: ${names(list)}`).join(". ");
  const total = [...elsewhere.values()].reduce((n, l) => n + l.length, 0);
  const users = [...new Set((members ?? []).map((m) => m.user_id as string))];
  if (!users.length) return;
  const { error } = await admin.from("notifications").insert(
    users.map((user_id) => ({
      workspace_id: c.workspace_id, user_id, kind: "matching_role",
      title: `${total} ${total === 1 ? "person" : "people"} waiting in other workspaces may fit ${c.name}`.slice(0, 300),
      body: `${body}. Only company owners and admins see this.`.slice(0, 1000), link: `/campaigns/${c.id}`,
    })),
  );
  if (error) logger.warn("role_wakes.notify_failed", { campaign: c.id, error: error.message });
}
