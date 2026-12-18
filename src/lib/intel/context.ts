import "server-only";
/**
 * Everything the team knows about one prospect, gathered for the AI before it
 * picks a play or writes a message: full work history with dates, how long
 * they usually stay, the team's past outreach to them, teammates already
 * connected, their past replies, earlier plays, and recent timing signals.
 *
 * Every part is best effort: a failing lookup leaves that part out, never the
 * draft. The text goes into the prompt as untrusted data (people wrote it).
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import type { Prospect } from "@/lib/db/types";
import { findPriorOutreach } from "@/lib/campaigns/prior-outreach";
import { findTeamConnections } from "@/lib/campaigns/team-connections";
import { prospectsOfSamePerson } from "@/lib/people";
import { loadProfile, refreshProfile, type ProfileRow } from "./profiles";
import { getCompanyBrief } from "./company";
import { openRolesAt } from "./open-roles";
import { renderOpenRoles, type OpenRoles } from "./open-roles-summary";
import { raiseBucket, renderCompanyBrief, type CompanyBrief } from "./company-brief";
import { nextAnniversary, profileFacts, seniorityOf, tenureBucket, type ProfileFacts, type Segment } from "./positions";

export type ContextTouch = { at: string | null; label: string; campaignName: string | null; replied: boolean; preview?: string | null };
export type ContextReply = { at: string; intent: string; summary: string | null };
export type ContextPlay = { at: string; play: string; reason: string | null };
export type ContextSignal = { at: string; kind: string; detail: Record<string, unknown>; elsewhere?: boolean };

export type ProspectContext = {
  profile: Pick<ProfileRow, "source" | "headline" | "location" | "about" | "positions" | "read_at"> | null;
  facts: ProfileFacts;
  segment: Segment & { raise: ReturnType<typeof raiseBucket> };
  /** Their current employer: funding and recent news (null when unknown). */
  company: CompanyBrief | null;
  /** Their company's brief is due a web search that couldn't run yet (the engine's per-tick cap). */
  companyPending?: boolean;
  /** Active job postings at their company (Wilbur's job feed); null when unknown. */
  openRoles?: OpenRoles | null;
  touches: ContextTouch[];
  connectedTeammates: string[];
  replies: ContextReply[];
  plays: ContextPlay[];
  signals: ContextSignal[];
};

async function part<T>(name: string, fallback: T, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    logger.warn("intel.context_part_failed", { part: name, error: (e as Error).message });
    return fallback;
  }
}

export async function buildProspectContext(args: {
  workspaceId: string;
  prospect: Pick<Prospect, "id" | "provider_id" | "public_identifier" | "linkedin_url" | "job_title">;
  /** Without a campaign the team's past outreach is left out (it's judged per campaign role). */
  campaign?: { id: string; name: string } | null;
  stepBodies?: string[];
  accountId?: string | null;
  /** Read the profile again when missing or stale (costs a read), and research their company when its brief is missing or stale (a web search). */
  refresh?: boolean;
  today?: Date;
}): Promise<ProspectContext> {
  const admin = createAdminClient();
  const today = args.today ?? new Date();
  const { workspaceId, prospect } = args;
  const since = new Date(today.getTime() - 365 * 86400_000).toISOString();

  const [profile, touches, connectedTeammates, replies, plays, signals] = await Promise.all([
    part("profile", null, () => (args.refresh ? refreshProfile({ workspaceId, prospect, accountId: args.accountId, now: today }) : loadProfile(workspaceId, prospect.id))),
    part("outreach", [] as ContextTouch[], async () => {
      if (!args.campaign) return [];
      const m = await findPriorOutreach(admin, { workspaceId, campaign: args.campaign, stepBodies: args.stepBodies, prospects: [{ id: prospect.id, providerIds: [prospect.provider_id] }] });
      return (m.get(prospect.id)?.touches ?? []).slice(0, 8).map((t) => ({ at: t.at, label: t.label, campaignName: t.campaignName, replied: t.replied, preview: t.preview ?? null }));
    }),
    part("connections", [] as string[], async () => {
      const tc = await findTeamConnections(admin, workspaceId, [{ key: prospect.id, providerId: prospect.provider_id, publicIdentifier: prospect.public_identifier }]);
      return (tc.matches.get(prospect.id) ?? []).map((id) => tc.accounts.get(id)?.name).filter((n): n is string => !!n);
    }),
    part("replies", [] as ContextReply[], async () => {
      const { data } = await admin.from("reply_classifications").select("intent, summary, created_at").eq("workspace_id", workspaceId).eq("prospect_id", prospect.id).order("created_at", { ascending: false }).limit(5);
      return ((data ?? []) as { intent: string; summary: string | null; created_at: string }[]).map((r) => ({ at: r.created_at, intent: r.intent, summary: r.summary }));
    }),
    part("plays", [] as ContextPlay[], async () => {
      const { data } = await admin.from("outreach_decisions").select("play, reason, created_at").eq("workspace_id", workspaceId).eq("prospect_id", prospect.id).order("created_at", { ascending: false }).limit(5);
      return ((data ?? []) as { play: string; reason: string | null; created_at: string }[]).map((r) => ({ at: r.created_at, play: r.play, reason: r.reason }));
    }),
    part("signals", [] as ContextSignal[], async () => {
      // The person's signals from every workspace (a job change is the same news everywhere).
      const ids = (await prospectsOfSamePerson(prospect.id)).map((p) => p.id);
      const { data } = await admin.from("prospect_signals").select("workspace_id, kind, detail, occurred_at").in("prospect_id", ids.length ? ids : [prospect.id]).gt("occurred_at", since).order("occurred_at", { ascending: false }).limit(8);
      return ((data ?? []) as { workspace_id: string; kind: string; detail: Record<string, unknown>; occurred_at: string }[]).map((r) => ({ at: r.occurred_at, kind: r.kind, detail: r.detail ?? {}, elsewhere: r.workspace_id !== workspaceId }))
        .filter((r) => !(r.elsewhere && r.kind === "matching_role")); // another workspace's roles stay there
    }),
  ]);

  const facts = profileFacts(profile?.positions ?? [], today);
  const { brief: company, pending: companyPending } = await part("company", { brief: null, pending: false }, () =>
    getCompanyBrief({ position: facts.current, hints: { location: profile?.location ?? null }, research: !!args.refresh, now: today }),
  );
  const openRoles = company?.domain ? await part("roles", null, () => openRolesAt(company.domain, today)) : null;
  return {
    profile,
    facts,
    company,
    companyPending,
    openRoles,
    segment: { tenure: tenureBucket(facts.monthsAtCompany ?? facts.monthsInRole), seniority: seniorityOf(facts.current?.title ?? prospect.job_title), raise: raiseBucket(company, today) },
    touches,
    connectedTeammates,
    replies,
    plays,
    signals,
  };
}

// ------------------------------------------------------------------------------ text

const day = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : "date unknown");
const span = (m: number | null) => (m === null ? "length unknown" : m < 12 ? `${m} month${m === 1 ? "" : "s"}` : `${Math.floor(m / 12)}y ${m % 12}m`);
const role = (p: { title: string | null; company: string | null }) => [p.title, p.company].filter(Boolean).join(" at ") || "unknown role";

/** A layoff at their company: public, but whether they were affected is unknown. */
function layoffLine(d: Record<string, unknown>): string {
  const size = typeof d.employees === "number" ? `${d.employees} people` : typeof d.percent === "number" ? `${Math.round(d.percent * 100)}% of staff` : null;
  const what = d.kind === "closure" ? "a closure" : "layoffs";
  const facts = [size, d.where ? `in ${String(d.where)}` : null, d.effective_on ? `effective ${String(d.effective_on)}` : null].filter(Boolean).join(", ");
  return `${String(d.company ?? "their company")} announced ${what} on ${String(d.announced_on ?? "?")}${facts ? ` (${facts})` : ""}. Public, but you don't know whether they were affected: never say or imply they were laid off; a warm, low-pressure note about what's next can fit`;
}

function signalLine(s: ContextSignal): string {
  if (s.kind === "job_change") return `job change: ${String(s.detail.from ?? "?")} to ${String(s.detail.to ?? "?")}`;
  if (s.kind === "work_anniversary") return `work anniversary: ${String(s.detail.years ?? "?")} year(s) on ${String(s.detail.on ?? "?")}`;
  if (s.kind === "company_news") return `company news at ${String(s.detail.company ?? "their company")}: ${String(s.detail.kind ?? "")}: ${String(s.detail.headline ?? "")}`;
  if (s.kind === "they_wrote") return `they wrote to the team${s.elsewhere ? " (elsewhere: don't mention it)" : ""}${s.detail.intent ? `, read as ${String(s.detail.intent).replace("_", " ")}` : ""}`;
  if (s.kind === "layoff") return layoffLine(s.detail);
  if (s.kind === "matching_role") return `a new role may fit them: ${String(s.detail.campaign ?? "?")}${s.detail.why ? ` (${String(s.detail.why)})` : ""}`;
  return s.kind;
}

/** The context as plain text for the prompt. Pure. */
export function renderProspectContext(c: ProspectContext, today: Date): string {
  const out: string[] = [];
  const f = c.facts;
  if (!c.profile?.positions?.length) {
    out.push("Work history: not on record. Don't assume how long they've been in their role or that it's new.");
  } else {
    if (f.current) {
      out.push(`Current role: ${role(f.current)}${f.current.start ? `, since ${f.current.start} (${span(f.monthsInRole)})` : " (start date unknown)"}${f.current.location ? `, ${f.current.location}` : ""}.`);
      if (f.rolesAtCompany > 1 && f.companySince) out.push(`  At ${f.current.company ?? "this company"} since ${f.companySince} (${span(f.monthsAtCompany)}) across ${f.rolesAtCompany} roles: a promotion or new title there is not a new job, so judge timing on time at the company.`);
      if (f.current.description) out.push(`  About this role: ${f.current.description}`);
    } else out.push("Current role: none listed (possibly between jobs).");
    if (f.previous.length) {
      out.push("Previous roles (newest first):");
      for (const p of f.previous.slice(0, 6)) out.push(`- ${role(p)}, ${p.start ?? "?"} to ${p.end ?? "?"} (${span(p.months)})`);
    }
    const pattern = [f.avgTenureMonths !== null ? `usually stays about ${span(f.avgTenureMonths)} per employer` : null, `${f.movesLast5y} employer(s) started in the last 5 years`].filter(Boolean).join("; ");
    out.push(`Pattern: ${pattern}.`);
    const ann = nextAnniversary(f.companySince ?? f.current?.start ?? null, today);
    if (ann && ann.inDays <= 120) out.push(`Next work anniversary: ${ann.years} year(s) at ${f.current?.company ?? "their company"} on ${ann.on} (in ${ann.inDays} days).`);
  }
  if (c.profile?.headline) out.push(`Headline: ${c.profile.headline}`);
  if (c.profile?.location) out.push(`Location: ${c.profile.location}`);
  if (c.profile?.about) out.push(`About: ${c.profile.about.slice(0, 600)}`);
  out.push(`Segment: ${c.segment.seniority} seniority, ${c.segment.tenure.replace(/_/g, " ")}.`);
  if (f.current?.company) {
    out.push(renderCompanyBrief(c.company, today));
    const roles = renderOpenRoles(c.company?.name ?? f.current.company, c.openRoles ?? null);
    if (roles) out.push(roles);
  }

  out.push(c.touches.length ? "The team's outreach to them so far (newest first):" : "The team's outreach to them so far: none on record.");
  for (const t of c.touches) out.push(`- ${day(t.at)}: ${t.label}${t.campaignName ? ` (${t.campaignName})` : ""}${t.replied ? ", they replied" : ""}${t.preview ? `: "${t.preview.slice(0, 160)}"` : ""}`);
  if (c.connectedTeammates.length) out.push(`Teammates already connected to them: ${c.connectedTeammates.join(", ")}.`);
  if (c.replies.length) {
    out.push("Their past replies (newest first):");
    for (const r of c.replies) out.push(`- ${day(r.at)}: ${r.intent}${r.summary ? `: ${r.summary}` : ""}`);
  }
  if (c.plays.length) {
    out.push("Earlier AI plays for them (newest first):");
    for (const p of c.plays) out.push(`- ${day(p.at)}: ${p.play}${p.reason ? `: ${p.reason}` : ""}`);
  }
  if (c.signals.length) {
    out.push("Recent timing signals:");
    for (const s of c.signals) out.push(`- ${day(s.at)}: ${signalLine(s)}`);
  }
  if (c.profile) out.push(`(Profile read ${day(c.profile.read_at)} via ${c.profile.source}.)`);
  return out.join("\n");
}
