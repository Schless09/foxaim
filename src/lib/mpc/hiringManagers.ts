import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { env } from "@/lib/env";
import { logger } from "@/lib/logger";
import { normalizeMpcCandidateProfile } from "@/lib/mpc/candidateProfile";
import { mpcCandidateIsLooking } from "@/lib/mpc/freshness";
import { readJudgments } from "@/lib/mpc/judge";
import { mpcJudgeProfileHash } from "@/lib/mpc/matchJudge";
import {
  MPC_HM_PICKS,
  mpcHeadcount,
  mpcHmEmployerDomain,
  mpcJobDesk,
  mpcHmDeskKey,
  mpcHmSearchTitles,
  mpcLinkedinSlug,
  mpcLinkedinUrl,
  mpcPickHiringManagers,
  type MpcHmDesk,
} from "@/lib/mpc/hmTitles";
import { loadCandidateJobs } from "@/lib/mpc/searches";
import { rankMpcSearchJobs, type MpcRankableSearchJob } from "@/lib/mpc/sharedSearchMatches";
import { normalizeCompanyDomain } from "@/lib/mpc/sharedSearchPlan";
import { mpcMatchKey } from "@/lib/mpc/dashboard-match";

/**
 * MpcBrain step 4: who hires for each matched role. For a company and desk (role family :
 * track), people come from, in order:
 *   1. Wilbur's company people (free),
 *   2. our saved company people (free; seeded from the old RecruitchaGTM cache),
 *   3. a Crustdata people search (paid),
 *   4. a Harvest LinkedIn search, when Crustdata finds nobody or fails (paid).
 * Titles pick the best 3 (hmTitles.ts). A company and desk is searched with a paid provider at
 * most every 90 days, picks are reused for 30 days, and paid searches stop at a daily cap per
 * workspace. Ported in spirit from RecruitchaGTMSaaS hiringManagersServer / hm-people-resolve,
 * with title rules instead of the model picker.
 */

type Admin = ReturnType<typeof createAdminClient>;

export type MpcHmPerson = {
  slug: string;
  full_name: string;
  title: string;
  linkedin_url: string;
  email: string;
  phone: string;
  source: string;
};

export type MpcHmRecord = {
  company_domain: string;
  desk: string;
  company_name: string;
  people: MpcHmPerson[];
  source: string;
  searched_at: string;
};

const DAY = 86_400_000;
export const MPC_HM_REUSE_DAYS = 30;
export const MPC_HM_PAID_RESEARCH_DAYS = 90;
const DEFAULT_DAILY_USD = 3;
/** Crustdata bills 0.03 credits a result; about $0.10 a credit. */
const CRUSTDATA_USD_PER_RESULT = 0.003;
const CRUSTDATA_LIMIT = 15;
/** Harvest short profiles are about $1.50 per thousand. */
const HARVEST_USD_PER_RESULT = 0.0015;
/** Matches per candidate that get hiring managers each run. */
export const MPC_HM_MATCHES_PER_CANDIDATE = 10;

export function mpcHmDailyCapUsd(): number {
  const cap = env().FOXAIM_MPC_HM_DAILY_USD;
  return typeof cap === "number" && Number.isFinite(cap) ? cap : DEFAULT_DAILY_USD;
}

const text = (v: unknown) => String(v ?? "").trim();

// ---------- Sources ----------

type Found = MpcHmPerson & { location: string };

async function wilburPeople(domain: string): Promise<Found[]> {
  const e = env();
  if (!e.WILBUR_SUPABASE_URL || !e.WILBUR_SUPABASE_SECRET_KEY) return [];
  const url = `${e.WILBUR_SUPABASE_URL.replace(/\/$/, "")}/rest/v1/charlotte_company_people?select=full_name,first_name,last_name,job_title,email,phone,linkedin_url,city,state,country,source&company_domain=eq.${encodeURIComponent(domain)}&limit=500`;
  try {
    const res = await fetch(url, {
      headers: { apikey: e.WILBUR_SUPABASE_SECRET_KEY, Authorization: `Bearer ${e.WILBUR_SUPABASE_SECRET_KEY}`, Accept: "application/json" },
      signal: AbortSignal.timeout(20_000),
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`Wilbur ${res.status}`);
    const rows = (await res.json()) as Array<Record<string, unknown>>;
    return rows.flatMap((r) => {
      const slug = mpcLinkedinSlug(text(r.linkedin_url));
      if (!slug) return [];
      const full = text(r.full_name) || [text(r.first_name), text(r.last_name)].filter(Boolean).join(" ");
      return [{ slug, full_name: full, title: text(r.job_title), linkedin_url: mpcLinkedinUrl(slug), email: text(r.email), phone: text(r.phone), source: "wilbur", location: [r.city, r.state, r.country].map(text).filter(Boolean).join(", ") }];
    });
  } catch (error) {
    logger.warn("mpc.hm_wilbur_failed", { error: (error as Error).message });
    return [];
  }
}

async function savedPeople(admin: Admin, domain: string): Promise<Found[]> {
  const { data, error } = await admin.from("mpc_company_people").select("linkedin_slug,full_name,title,email,phone,location,source").eq("company_domain", domain).limit(1000);
  if (error) {
    logger.warn("mpc.hm_saved_failed", { error: error.message });
    return [];
  }
  return (data ?? []).map((r) => ({
    slug: text(r.linkedin_slug),
    full_name: text(r.full_name),
    title: text(r.title),
    linkedin_url: mpcLinkedinUrl(text(r.linkedin_slug)),
    email: text(r.email),
    phone: text(r.phone),
    source: text(r.source) || "saved",
    location: text(r.location),
  }));
}

type PaidResult = { people: Found[]; costUsd: number; error: string };

let fetcher: typeof fetch = (...a) => fetch(...a);
/** Test hook for the paid providers. */
export function __setMpcHmFetch(f: typeof fetch | null) {
  fetcher = f ?? ((...a) => fetch(...a));
}

type CrustProfile = {
  basic_profile?: { name?: string; current_title?: string; location?: { full_location?: string } };
  social_handles?: { professional_network_identifier?: { profile_url?: string } };
  experience?: { employment_details?: { current?: Record<string, unknown> | Array<Record<string, unknown>> } };
};

export function mpcCrustdataPerson(p: CrustProfile, domain: string): Found | null {
  const slug = mpcLinkedinSlug(text(p.social_handles?.professional_network_identifier?.profile_url));
  const name = text(p.basic_profile?.name);
  if (!slug || !name) return null;
  const current = p.experience?.employment_details?.current;
  const jobs = Array.isArray(current) ? current : current ? [current] : [];
  const here = jobs.find((j) => normalizeCompanyDomain(text(j.company_website_domain)) === domain) ?? null;
  // Someone whose current jobs are all elsewhere is not at this company any more.
  if (jobs.length && !here) return null;
  const title = text(here?.title) || text(p.basic_profile?.current_title);
  return { slug, full_name: name, title, linkedin_url: mpcLinkedinUrl(slug), email: "", phone: "", source: "crustdata", location: text(p.basic_profile?.location?.full_location) };
}

async function crustdataSearch(domain: string, titles: string[]): Promise<PaidResult> {
  const key = env().CRUSTDATA_API_KEY?.trim();
  if (!key) return { people: [], costUsd: 0, error: "not_configured" };
  const body = {
    filters: {
      op: "and",
      conditions: [
        { field: "experience.employment_details.current.company_website_domain", type: "=", value: domain },
        { op: "or", conditions: titles.map((value) => ({ field: "experience.employment_details.current.title", type: "(.)", value })) },
      ],
    },
    limit: CRUSTDATA_LIMIT,
    fields: ["basic_profile", "social_handles", "experience"],
  };
  try {
    const res = await fetcher("https://api.crustdata.com/person/search", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "x-api-version": "2025-11-01" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(45_000),
      cache: "no-store",
    });
    const json = (await res.json().catch(() => null)) as { profiles?: CrustProfile[] } | null;
    if (!res.ok) return { people: [], costUsd: 0, error: `crustdata ${res.status}` };
    const profiles = Array.isArray(json?.profiles) ? json.profiles : [];
    return { people: profiles.map((p) => mpcCrustdataPerson(p, domain)).filter((p): p is Found => !!p), costUsd: profiles.length * CRUSTDATA_USD_PER_RESULT, error: "" };
  } catch (error) {
    return { people: [], costUsd: 0, error: (error as Error).message.slice(0, 200) };
  }
}

type HarvestLead = { linkedinUrl?: string; firstName?: string; lastName?: string; location?: { linkedinText?: string }; currentPositions?: Array<{ title?: string; companyName?: string }> };

async function harvestSearch(companyLinkedinUrl: string, titles: string[]): Promise<PaidResult> {
  const key = env().HARVEST_API_KEY?.trim();
  if (!key) return { people: [], costUsd: 0, error: "not_configured" };
  if (!/linkedin\.com\/company\//i.test(companyLinkedinUrl)) return { people: [], costUsd: 0, error: "no_company_linkedin" };
  const params = new URLSearchParams({ currentCompanies: companyLinkedinUrl, currentJobTitles: titles.join(","), page: "1" });
  try {
    const res = await fetcher(`https://api.harvest-api.com/linkedin/lead-search?${params}`, {
      headers: { "X-API-Key": key, accept: "application/json" },
      signal: AbortSignal.timeout(45_000),
      cache: "no-store",
    });
    const json = (await res.json().catch(() => null)) as { elements?: HarvestLead[]; cost?: unknown; error?: unknown } | null;
    if (!res.ok || json?.error) return { people: [], costUsd: 0, error: `harvest ${res.status}` };
    const elements = Array.isArray(json?.elements) ? json.elements : [];
    const people = elements.flatMap((el) => {
      const slug = mpcLinkedinSlug(text(el.linkedinUrl));
      const full = [text(el.firstName), text(el.lastName)].filter(Boolean).join(" ");
      if (!slug || !full) return [];
      return [{ slug, full_name: full, title: text(el.currentPositions?.[0]?.title), linkedin_url: mpcLinkedinUrl(slug), email: "", phone: "", source: "harvest", location: text(el.location?.linkedinText) }];
    });
    const stated = Number(json?.cost);
    return { people, costUsd: Number.isFinite(stated) && stated >= 0 ? stated : elements.length * HARVEST_USD_PER_RESULT, error: "" };
  } catch (error) {
    return { people: [], costUsd: 0, error: (error as Error).message.slice(0, 200) };
  }
}

// ---------- Saving ----------

async function mergeCompanyPeople(admin: Admin, domain: string, people: Found[]): Promise<void> {
  if (!people.length) return;
  const rows = people.map((p) => ({ company_domain: domain, linkedin_slug: p.slug, linkedin_url: p.linkedin_url, full_name: p.full_name, title: p.title, email: p.email, phone: p.phone, location: p.location, source: p.source }));
  const { error } = await admin.rpc("mpc_merge_company_people", { rows });
  if (error) logger.warn("mpc.hm_merge_failed", { error: error.message });
}

/** Paid spend today for the workspace, from the search log. */
export async function hmSpentTodayUsd(admin: Admin, workspaceId: string, now: Date = new Date()): Promise<number> {
  const dayStart = new Date(now);
  dayStart.setUTCHours(0, 0, 0, 0);
  const { data, error } = await admin.from("mpc_hm_searches").select("cost_usd").eq("workspace_id", workspaceId).gte("created_at", dayStart.toISOString()).limit(20000);
  if (error) throw new Error(error.message);
  return (data ?? []).reduce((sum, row) => sum + (Number(row.cost_usd) || 0), 0);
}

async function paidSearchedRecently(admin: Admin, domain: string, desk: string, now: Date): Promise<boolean> {
  const since = new Date(now.getTime() - MPC_HM_PAID_RESEARCH_DAYS * DAY).toISOString();
  const { data } = await admin.from("mpc_hm_searches").select("id").eq("company_domain", domain).eq("desk", desk).eq("error", "").gte("created_at", since).limit(1);
  return !!data?.length;
}

function mergeFound(lists: Found[][]): Found[] {
  const bySlug = new Map<string, Found>();
  for (const list of lists) {
    for (const p of list) {
      const had = bySlug.get(p.slug);
      if (!had) bySlug.set(p.slug, { ...p });
      else bySlug.set(p.slug, { ...had, title: had.title || p.title, full_name: had.full_name || p.full_name, email: had.email || p.email, phone: had.phone || p.phone, location: had.location || p.location });
    }
  }
  return [...bySlug.values()];
}

function emailAtCompany(email: string, domain: string): string {
  const at = email.toLowerCase().split("@")[1] ?? "";
  return at && (at === domain || at.endsWith(`.${domain}`)) ? email : "";
}

export type MpcHmFindResult = { record: MpcHmRecord | null; status: "reused" | "found" | "none" | "daily_cap" | "no_domain"; costUsd: number };

/**
 * Finds the hiring managers for one company and desk in a workspace and saves the picks.
 * `allowPaid` false keeps it to the free sources.
 */
export async function findHiringManagers(args: {
  workspaceId: string;
  domain: string;
  companyName: string;
  companyLinkedinUrl?: string;
  desk: MpcHmDesk;
  companySize?: string;
  admin?: Admin;
  allowPaid?: boolean;
  force?: boolean;
  now?: Date;
}): Promise<MpcHmFindResult> {
  const admin = args.admin ?? createAdminClient();
  const now = args.now ?? new Date();
  const domain = mpcHmEmployerDomain(args.domain);
  if (!domain) return { record: null, status: "no_domain", costUsd: 0 };
  const deskKey = mpcHmDeskKey(args.desk);
  if (!args.force) {
    const { data: saved } = await admin.from("mpc_hiring_managers").select("company_domain,desk,company_name,people,source,searched_at").eq("workspace_id", args.workspaceId).eq("company_domain", domain).eq("desk", deskKey).maybeSingle();
    if (saved && now.getTime() - new Date(String(saved.searched_at)).getTime() < MPC_HM_REUSE_DAYS * DAY) {
      return { record: saved as MpcHmRecord, status: "reused", costUsd: 0 };
    }
  }

  const headcount = mpcHeadcount(args.companySize ?? "");
  const [wilbur, saved] = await Promise.all([wilburPeople(domain), savedPeople(admin, domain)]);
  let pool = mergeFound([saved, wilbur]);
  let picks = mpcPickHiringManagers(pool, args.desk, headcount);
  let source = picks.length ? "cache" : "";
  let costUsd = 0;
  let capped = false;

  // Two good names is enough; otherwise pay for a search unless this desk was searched lately.
  if (picks.length < 2 && args.allowPaid !== false && !(await paidSearchedRecently(admin, domain, deskKey, now))) {
    const cap = mpcHmDailyCapUsd();
    if ((await hmSpentTodayUsd(admin, args.workspaceId, now)) >= cap) {
      capped = true;
    } else {
      const titles = mpcHmSearchTitles(args.desk, headcount);
      const log = async (provider: string, r: PaidResult) => {
        if (r.error === "not_configured" || r.error === "no_company_linkedin") return;
        await admin.from("mpc_hm_searches").insert({ workspace_id: args.workspaceId, company_domain: domain, desk: deskKey, provider, found: r.people.length, cost_usd: r.costUsd, error: r.error, created_at: now.toISOString() });
      };
      let paid = await crustdataSearch(domain, titles);
      await log("crustdata", paid);
      costUsd += paid.costUsd;
      let paidPicks = mpcPickHiringManagers(paid.people, args.desk, headcount);
      if (!paidPicks.length && args.companyLinkedinUrl) {
        const backup = await harvestSearch(args.companyLinkedinUrl, titles);
        await log("harvest", backup);
        costUsd += backup.costUsd;
        if (backup.people.length) paid = backup;
        paidPicks = mpcPickHiringManagers(backup.people, args.desk, headcount);
      }
      if (paid.people.length) {
        await mergeCompanyPeople(admin, domain, paid.people);
        pool = mergeFound([pool, paid.people]);
        picks = mpcPickHiringManagers(pool, args.desk, headcount);
        source = paidPicks.length ? paid.people[0].source : source;
      }
    }
  }

  // Wilbur people go into our cache too, so they survive Wilbur pruning them.
  const fromWilbur = picks.filter((p) => p.source === "wilbur");
  if (fromWilbur.length) await mergeCompanyPeople(admin, domain, fromWilbur);

  if (!picks.length) {
    return { record: null, status: capped ? "daily_cap" : "none", costUsd };
  }
  const record: MpcHmRecord = {
    company_domain: domain,
    desk: deskKey,
    company_name: args.companyName,
    people: picks.slice(0, MPC_HM_PICKS).map((p) => ({ slug: p.slug, full_name: p.full_name, title: p.title, linkedin_url: p.linkedin_url, email: emailAtCompany(p.email, domain), phone: p.phone, source: p.source })),
    source: source || "cache",
    searched_at: now.toISOString(),
  };
  const { error } = await admin.from("mpc_hiring_managers").upsert({ workspace_id: args.workspaceId, ...record }, { onConflict: "workspace_id,company_domain,desk" });
  if (error) throw new Error(error.message);
  return { record, status: "found", costUsd };
}

// ---------- Per candidate ----------

export type MpcHmCandidateResult = { companies: number; found: number; costUsd: number; skipped: "" | "daily_cap" | "no_profile" };

/** Hiring managers for the candidate's top qualified matches. */
export async function hiringManagersForCandidate(args: { workspaceId: string; candidateId: string; admin?: Admin; limit?: number; now?: Date }): Promise<MpcHmCandidateResult> {
  const admin = args.admin ?? createAdminClient();
  const { data: cand } = await admin.from("mpc_candidates").select("id,status,profile").eq("workspace_id", args.workspaceId).eq("id", args.candidateId).maybeSingle();
  if (!cand?.profile || !mpcCandidateIsLooking(String(cand.status))) return { companies: 0, found: 0, costUsd: 0, skipped: "no_profile" };
  const profile = normalizeMpcCandidateProfile(cand.profile);
  const [{ searches, jobs, stages }, judgments] = await Promise.all([
    loadCandidateJobs(admin, args.workspaceId, args.candidateId),
    readJudgments(admin, args.candidateId, mpcJudgeProfileHash(profile)),
  ]);
  const searchById = new Map(searches.map((s) => [s.id, s]));
  const jobByKey = new Map(jobs.map((j) => [mpcMatchKey(j.listing_url, j.company_name, j.title), j]));
  const top = rankMpcSearchJobs({ profile, jobs, stages, judgments })
    .filter((m) => !m.disqualified_reasons?.length)
    .slice(0, args.limit ?? MPC_HM_MATCHES_PER_CANDIDATE);
  const done = new Set<string>();
  let found = 0;
  let cost = 0;
  let companies = 0;
  for (const m of top) {
    const job = jobByKey.get(m.key) as (MpcRankableSearchJob & { search_id?: string }) | undefined;
    if (!job) continue;
    const desk = mpcJobDesk(job, searchById);
    const domain = mpcHmEmployerDomain(job.company_domain);
    const pair = `${domain}|${mpcHmDeskKey(desk)}`;
    if (!domain || done.has(pair)) continue;
    done.add(pair);
    companies++;
    const r = await findHiringManagers({ workspaceId: args.workspaceId, domain, companyName: job.company_name, companyLinkedinUrl: job.company_linkedin_url, desk, companySize: job.company_size, admin, now: args.now });
    cost += r.costUsd;
    if (r.record) found++;
    if (r.status === "daily_cap") return { companies, found, costUsd: cost, skipped: "daily_cap" };
  }
  return { companies, found, costUsd: cost, skipped: "" };
}

/** Hourly: hiring managers for looking candidates' top matches, until the deadline or the cap. */
export async function runDueHiringManagers(opts: { deadline: number; admin?: Admin }): Promise<Record<string, MpcHmCandidateResult>> {
  const admin = opts.admin ?? createAdminClient();
  const { data: enabled } = await admin.from("workspace_settings").select("workspace_id").eq("mpc_enabled", true);
  const out: Record<string, MpcHmCandidateResult> = {};
  for (const w of enabled ?? []) {
    const { data: cands } = await admin.from("mpc_candidates").select("id").eq("workspace_id", w.workspace_id).eq("status", "active").not("profile", "is", null).order("profile_built_at", { ascending: false, nullsFirst: false }).limit(100);
    for (const c of cands ?? []) {
      if (Date.now() > opts.deadline) return out;
      const r = await hiringManagersForCandidate({ workspaceId: String(w.workspace_id), candidateId: String(c.id), admin });
      if (r.companies || r.skipped) out[String(c.id)] = r;
      if (r.skipped === "daily_cap") break;
    }
  }
  return out;
}

/** Saved picks by `${company_domain}|${desk}`, for the candidate page. */
export async function readHiringManagers(admin: Admin, workspaceId: string, domains: string[]): Promise<Map<string, MpcHmRecord>> {
  const out = new Map<string, MpcHmRecord>();
  const wanted = [...new Set(domains.map(mpcHmEmployerDomain).filter(Boolean))];
  for (let i = 0; i < wanted.length; i += 200) {
    const { data, error } = await admin.from("mpc_hiring_managers").select("company_domain,desk,company_name,people,source,searched_at").eq("workspace_id", workspaceId).in("company_domain", wanted.slice(i, i + 200));
    if (error) {
      logger.warn("mpc.hm_read_failed", { error: error.message });
      return out;
    }
    for (const row of (data ?? []) as MpcHmRecord[]) out.set(`${row.company_domain}|${row.desk}`, row);
  }
  return out;
}


// ---------- One-time import from the old RecruitchaGTM cache ----------

const RGTM_CURSOR = "rgtm_hiring_manager_cache";
const RGTM_CLIENT = "00000000-0000-4000-8000-0000000000c1";
const RGTM_PAGE = 1000;
const RGTM_SKIP_SOURCES = new Set(["e2e_cleanup", "empty"]);

export type MpcRgtmImportRow = {
  id: string;
  company_domain_normalized: string | null;
  hiring_manager_first_name: string | null;
  hiring_manager_last_name: string | null;
  hiring_manager_title: string | null;
  hiring_manager_email: string | null;
  hiring_manager_phone: string | null;
  hiring_manager_linkedin_url: string | null;
  hiring_manager_linkedin_url_norm: string | null;
  source: string | null;
  last_seen_at: string | null;
};

export function mpcRgtmRowToPerson(r: MpcRgtmImportRow) {
  const domain = normalizeCompanyDomain(text(r.company_domain_normalized));
  const slug = mpcLinkedinSlug(text(r.hiring_manager_linkedin_url)) || mpcLinkedinSlug(text(r.hiring_manager_linkedin_url_norm));
  if (!domain || !slug || RGTM_SKIP_SOURCES.has(text(r.source))) return null;
  return {
    company_domain: domain,
    linkedin_slug: slug,
    linkedin_url: mpcLinkedinUrl(slug),
    full_name: [text(r.hiring_manager_first_name), text(r.hiring_manager_last_name)].filter(Boolean).join(" "),
    title: text(r.hiring_manager_title),
    email: text(r.hiring_manager_email).toLowerCase(),
    phone: text(r.hiring_manager_phone),
    location: "",
    source: `rgtm_${text(r.source) || "cache"}`,
    seen_at: r.last_seen_at || null,
  };
}

/**
 * Copies the old RecruitchaGTM hiring_manager_cache into mpc_company_people, a page at a time,
 * resuming from the saved cursor. Needs RGTM_SUPABASE_URL and RGTM_SUPABASE_SECRET_KEY; does
 * nothing without them or once done.
 */
export async function importRgtmHiringManagers(opts: { deadline: number; admin?: Admin }): Promise<{ imported: number; done: boolean; skipped?: string }> {
  const e = env();
  if (!e.RGTM_SUPABASE_URL || !e.RGTM_SUPABASE_SECRET_KEY) return { imported: 0, done: false, skipped: "not_configured" };
  const admin = opts.admin ?? createAdminClient();
  const { data: state } = await admin.from("mpc_import_cursors").select("cursor,rows,done").eq("name", RGTM_CURSOR).maybeSingle();
  if (state?.done) return { imported: 0, done: true };
  let cursor = text(state?.cursor);
  let total = Number(state?.rows) || 0;
  let imported = 0;
  const base = e.RGTM_SUPABASE_URL.replace(/\/$/, "");
  const cols = "id,company_domain_normalized,hiring_manager_first_name,hiring_manager_last_name,hiring_manager_title,hiring_manager_email,hiring_manager_phone,hiring_manager_linkedin_url,hiring_manager_linkedin_url_norm,source,last_seen_at";
  while (Date.now() < opts.deadline) {
    const url = `${base}/rest/v1/hiring_manager_cache_prod?select=${cols}&mt_client_id=eq.${RGTM_CLIENT}${cursor ? `&id=gt.${cursor}` : ""}&order=id.asc&limit=${RGTM_PAGE}`;
    let rows: MpcRgtmImportRow[];
    try {
      const res = await fetch(url, { headers: { apikey: e.RGTM_SUPABASE_SECRET_KEY, Authorization: `Bearer ${e.RGTM_SUPABASE_SECRET_KEY}`, Accept: "application/json" }, signal: AbortSignal.timeout(30_000), cache: "no-store" });
      if (!res.ok) throw new Error(`RecruitchaGTM ${res.status}`);
      rows = (await res.json()) as MpcRgtmImportRow[];
    } catch (error) {
      const message = (error as Error).message.slice(0, 300);
      await admin.from("mpc_import_cursors").upsert({ name: RGTM_CURSOR, cursor, rows: total, done: false, error: message, updated_at: new Date().toISOString() }, { onConflict: "name" });
      logger.warn("mpc.rgtm_import_failed", { error: message });
      return { imported, done: false, skipped: "error" };
    }
    if (!rows.length) {
      await admin.from("mpc_import_cursors").upsert({ name: RGTM_CURSOR, cursor, rows: total, done: true, error: "", updated_at: new Date().toISOString() }, { onConflict: "name" });
      return { imported, done: true };
    }
    const people = rows.map(mpcRgtmRowToPerson).filter((p): p is NonNullable<typeof p> => !!p);
    if (people.length) {
      const { error } = await admin.rpc("mpc_merge_company_people", { rows: people });
      if (error) throw new Error(error.message);
    }
    imported += people.length;
    total += people.length;
    cursor = rows[rows.length - 1].id;
    await admin.from("mpc_import_cursors").upsert({ name: RGTM_CURSOR, cursor, rows: total, done: false, error: "", updated_at: new Date().toISOString() }, { onConflict: "name" });
    if (rows.length < RGTM_PAGE) {
      await admin.from("mpc_import_cursors").upsert({ name: RGTM_CURSOR, cursor, rows: total, done: true, error: "", updated_at: new Date().toISOString() }, { onConflict: "name" });
      return { imported, done: true };
    }
  }
  return { imported, done: false };
}
