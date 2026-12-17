import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { env } from "@/lib/env";
import { logger } from "@/lib/logger";
import { isLikelyStaffingCompanyName, isStaffingIndustry } from "@/lib/mpc/agency";
import { mpcWorkModelFromText } from "@/lib/mpc/boardPostingFacts";
import { normalizeMpcCandidateProfile, type MpcCandidateProfile } from "@/lib/mpc/candidateProfile";
import { mpcResolveCompanySize, type MpcCompanySizeRecord } from "@/lib/mpc/companySize";
import {
  resolveMpcCompanyStage,
  type MpcCompanyFactsInput,
  type MpcCompanyStage,
  type MpcFundingRoundInput,
} from "@/lib/mpc/companyStage";
import { mpcMatchKey, type MpcDashboardMatch } from "@/lib/mpc/dashboard-match";
import { mpcHmKey } from "@/lib/mpc/hmTitles";
import { mpcCandidateIsLooking } from "@/lib/mpc/freshness";
import {
  MPC_EMPTY_JOB_TERMS,
  mpcH1bHistory,
  mpcJobTermsFromHandy,
  mpcWithH1b,
  readMpcJobTerms,
  type MpcHandyTermsRow,
  type MpcJobTerms,
} from "@/lib/mpc/jobTerms";
import { mpcPlainJobDescription } from "@/lib/mpc/jobText";
import type { MpcStage } from "@/lib/mpc/candidateProfile";
import { mpcNoSearchNote, mpcSearchCovers, mpcSharedSearchSpecs, type MpcSharedSearchSpec } from "@/lib/mpc/sharedSearchKey";
import { rankMpcSearchJobs, type MpcRankableSearchJob } from "@/lib/mpc/sharedSearchMatches";
import type { MpcMatchJudgment } from "@/lib/mpc/matchJudge";
import {
  companyStageKey,
  handyJobsQueryPath,
  handyRowToWarehouseRow,
  jobInCountry,
  jobWithinCircle,
  MPC_HANDY_ID_PREFIX,
  MPC_SEARCH_MAX_PAGES,
  mpcSearchJobFactUpdates,
  mpcSearchJobIdsToDrop,
  mpcSearchJobInTargetWindow,
  mpcSearchJobIsLive,
  mpcSearchJobSizeUpdates,
  mpcSearchWindowComplete,
  normalizeCompanyDomain,
  readWarehouseLocations,
  searchJobInsert,
  sharedSearchInsertFromSpec,
  sharedSearchSpecFromRow,
  sharedSearchWarehouseRequest,
  titleLooksLikeAgencyRequisition,
  type MpcHandyJobRow,
  type MpcSearchJobInsert,
  type MpcSharedSearchRow,
  type MpcStoredJobFacts,
  type MpcWarehouseCompanyFacts,
  type MpcWarehouseJobRow,
  type MpcWarehouseRequest,
} from "@/lib/mpc/sharedSearchPlan";

/**
 * MpcBrain matching: shared searches of Wilbur's `handy_jobs` (company job boards), one per
 * role family x track x market in a workspace, read daily. Reads are free; nothing here spends
 * credits. Ported from RecruitchaGTMSaaS sharedSearches / sharedSearchDb / sharedSearchRunner,
 * without live job-board reads or geocoding (a metro needs a preset circle).
 */

type Admin = ReturnType<typeof createAdminClient>;

const SEARCH_COLUMNS =
  "id,workspace_id,search_key,role_kind,role_family,role_title,role_track,market_kind,market_country,metro_id,metro_label,status,last_run_at,last_run_status,last_run_error,last_run_jobs,created_at,updated_at";
const JOB_COLUMNS =
  "id,workspace_id,search_id,warehouse_job_id,title,company_name,company_domain,company_linkedin_url,company_logo_url,warehouse_company_id,listing_url,location_label,work_model,experience_level,industries,company_size,job_terms,date_posted,first_seen_at";

export class MpcWarehouseError extends Error {}

/** Where to search when the call names no place: Recruitcha's market is SF startups. */
export const MPC_SEARCH_OPTIONS = { defaultPlace: "San Francisco, CA" } as const;

// ---------- Wilbur reads ----------

/** One PostgREST read of the Wilbur warehouse. */
async function wilburGet<T>(pathWithQuery: string): Promise<T[]> {
  const e = env();
  if (!e.WILBUR_SUPABASE_URL || !e.WILBUR_SUPABASE_SECRET_KEY) throw new MpcWarehouseError("Wilbur warehouse is not configured.");
  const url = e.WILBUR_SUPABASE_URL.replace(/\/$/, "");
  const res = await fetch(`${url}${pathWithQuery.startsWith("/") ? "" : "/"}${pathWithQuery}`, {
    headers: { apikey: e.WILBUR_SUPABASE_SECRET_KEY, Authorization: `Bearer ${e.WILBUR_SUPABASE_SECRET_KEY}`, Accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) throw new MpcWarehouseError(`Wilbur ${res.status}: ${text.slice(0, 300)}`);
  if (!text.trim()) return [];
  const parsed = JSON.parse(text) as unknown;
  return Array.isArray(parsed) ? (parsed as T[]) : [];
}

function inList(values: string[]): string {
  return encodeURIComponent(`(${values.map((value) => `"${value.replace(/"/g, '\\"')}"`).join(",")})`);
}

/** Every job-board row in the window, newest first, up to MPC_SEARCH_MAX_PAGES pages. */
async function fetchHandyJobs(req: MpcWarehouseRequest, circle: MpcWarehouseRequest["circle"]) {
  const out: MpcWarehouseJobRow[] = [];
  const seen = new Set<string>();
  let lastPage = 0;
  for (let page = 0; page < MPC_SEARCH_MAX_PAGES; page += 1) {
    const rows = await wilburGet<MpcHandyJobRow>(handyJobsQueryPath(req, circle, page * req.limit));
    for (const row of rows) {
      if (seen.has(String(row.id))) continue;
      seen.add(String(row.id));
      out.push(handyRowToWarehouseRow(row));
    }
    lastPage = rows.length;
    if (rows.length < req.limit) break;
  }
  return { rows: out, complete: mpcSearchWindowComplete(lastPage, req.limit) };
}

async function fetchWarehouseJobs(search: MpcSharedSearchRow, now: Date) {
  const req = sharedSearchWarehouseRequest(search, now);
  if (req.market === "remote") {
    const board = await fetchHandyJobs(req, null);
    return { jobs: board.rows.filter((job) => jobInCountry(readWarehouseLocations(job.locations), req.country)), complete: board.complete };
  }
  if (!req.circle) throw new MpcWarehouseError(`No map area for "${req.place_label}" yet.`);
  const circle = req.circle;
  const board = await fetchHandyJobs(req, circle);
  return { jobs: board.rows.filter((job) => jobWithinCircle(readWarehouseLocations(job.locations), circle)), complete: board.complete };
}

const COMPANY_BATCH = 50;
const COMPANY_FACTS_SELECT = [
  "id",
  "domain",
  "logo_url",
  "is_agency",
  "industries",
  "company_size",
  "funding_stage",
  "funding_stage_norm",
  "ipo_status:profile_json->>ipo_status",
  "company_type:profile_json->>company_type",
  "h1b_counts:profile_json->h1b_annual_job_counts",
  "h1b_titles:profile_json->h1b_title_distribution",
].join(",");

type CompanyRef = Pick<MpcWarehouseJobRow, "company_id" | "company_domain" | "company_name">;
type DomainSizeRecord = { domain: string | null } & MpcCompanySizeRecord;

/** Company facts by warehouse id, or by domain for board rows with no id. Size agreed across the domain's records. */
async function fetchCompanyFacts(jobs: CompanyRef[]): Promise<(job: CompanyRef) => MpcWarehouseCompanyFacts | undefined> {
  const byId = new Map<string, MpcWarehouseCompanyFacts>();
  const byDomain = new Map<string, MpcWarehouseCompanyFacts>();
  const ids = [...new Set(jobs.map((job) => String(job.company_id || "")).filter(Boolean))];
  const domains = [...new Set(jobs.filter((job) => !job.company_id).map((job) => normalizeCompanyDomain(job.company_domain)).filter(Boolean))];
  for (const [column, values] of [["id", ids], ["domain", domains]] as const) {
    for (let i = 0; i < values.length; i += COMPANY_BATCH) {
      const rows = await wilburGet<MpcWarehouseCompanyFacts>(
        `/rest/v1/jobo_companies?select=${encodeURIComponent(COMPANY_FACTS_SELECT)}&${column}=in.${inList(values.slice(i, i + COMPANY_BATCH))}`
      );
      for (const row of rows) {
        if (row?.id) byId.set(String(row.id), row);
        const domain = normalizeCompanyDomain(row?.domain);
        if (domain && !byDomain.has(domain)) byDomain.set(domain, row);
      }
    }
  }
  const linked = (job: CompanyRef) => (job.company_id ? byId.get(String(job.company_id)) : byDomain.get(normalizeCompanyDomain(job.company_domain)));
  const domainOf = (job: CompanyRef) => normalizeCompanyDomain(linked(job)?.domain || job.company_domain);
  const names = new Map<string, string[]>();
  for (const job of jobs) {
    const domain = domainOf(job);
    const name = String(job.company_name || "").trim();
    if (domain && name) names.set(domain, [...new Set([...(names.get(domain) || []), name])]);
  }
  const sizes = await resolveDomainSizes(names);
  return (job) => {
    const company = linked(job);
    const domain = domainOf(job);
    // "" means the records disagree: unknown, so it can't disqualify anyone.
    return company && sizes.has(domain) ? { ...company, company_size: sizes.get(domain) || "" } : company;
  };
}

const WAREHOUSE_MAX_ROWS = 1000;

async function readDomainRecords(domains: string[]): Promise<{ rows: DomainSizeRecord[]; complete: Set<string> }> {
  const rows = await wilburGet<DomainSizeRecord>(
    `/rest/v1/jobo_companies?select=${encodeURIComponent("name,domain,company_size,ipo_status:profile_json->>ipo_status")}&domain=in.${inList(domains)}&limit=${WAREHOUSE_MAX_ROWS}`
  );
  if (rows.length < WAREHOUSE_MAX_ROWS) return { rows, complete: new Set(domains) };
  if (domains.length === 1) return { rows: [], complete: new Set() };
  const half = Math.ceil(domains.length / 2);
  const [a, b] = await Promise.all([readDomainRecords(domains.slice(0, half)), readDomainRecords(domains.slice(half))]);
  return { rows: [...a.rows, ...b.rows], complete: new Set([...a.complete, ...b.complete]) };
}

async function resolveDomainSizes(namesByDomain: Map<string, string[]>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const domains = [...namesByDomain.keys()].filter(Boolean);
  for (let i = 0; i < domains.length; i += COMPANY_BATCH) {
    try {
      const { rows, complete } = await readDomainRecords(domains.slice(i, i + COMPANY_BATCH));
      const byDomain = new Map<string, MpcCompanySizeRecord[]>();
      for (const row of rows) {
        const domain = normalizeCompanyDomain(row.domain);
        if (domain) byDomain.set(domain, [...(byDomain.get(domain) || []), row]);
      }
      for (const domain of complete) {
        const records = byDomain.get(domain);
        if (records) out.set(domain, mpcResolveCompanySize(records, namesByDomain.get(domain) || []));
      }
    } catch (error) {
      logger.warn("mpc.company_size_read_skipped", { error: (error as Error).message });
    }
  }
  return out;
}

const TERMS_BATCH = 25;
type JobFacts = { terms: MpcJobTerms; work_model: string };

/** Pay band, right-to-work flags and work model read off each board posting's description. Best effort. */
async function fetchJobFacts(warehouseJobIds: string[]): Promise<Map<string, JobFacts>> {
  const out = new Map<string, JobFacts>();
  const ids = warehouseJobIds.filter((id) => id.startsWith(MPC_HANDY_ID_PREFIX)).map((id) => id.slice(MPC_HANDY_ID_PREFIX.length));
  for (let i = 0; i < ids.length; i += TERMS_BATCH) {
    try {
      const rows = await wilburGet<MpcHandyTermsRow & { id: string; description?: string | null }>(
        `/rest/v1/handy_jobs?select=id,salary_min,salary_max,salary_currency,description&id=in.${inList(ids.slice(i, i + TERMS_BATCH))}`
      );
      for (const row of rows) {
        const text = mpcPlainJobDescription(String(row.description || ""), 50_000);
        out.set(`${MPC_HANDY_ID_PREFIX}${row.id}`, { terms: mpcJobTermsFromHandy(row), work_model: mpcWorkModelFromText(text) });
      }
    } catch (error) {
      logger.warn("mpc.job_terms_read_skipped", { error: (error as Error).message });
    }
  }
  return out;
}

function isAgency(job: MpcWarehouseJobRow, company: MpcWarehouseCompanyFacts | undefined): boolean {
  if (job.is_staffing === true || company?.is_agency === true) return true;
  if (titleLooksLikeAgencyRequisition(String(job.title || ""))) return true;
  if ((company?.industries || []).some((industry) => isStaffingIndustry(String(industry)))) return true;
  return isLikelyStaffingCompanyName(String(job.company_name || ""));
}

type CompanyStageInput = { key: string; domain: string; facts: MpcCompanyFactsInput | null };

/** One search's jobs (agencies dropped), with pay and size, and the companies for stage resolution. */
async function fetchSearchJobs(search: MpcSharedSearchRow, now: Date) {
  const { jobs, complete } = await fetchWarehouseJobs(search, now);
  const factsFor = await fetchCompanyFacts(jobs);
  const kept = jobs.filter((job) => !isAgency(job, factsFor(job)));
  const jobFacts = await fetchJobFacts(kept.map((job) => job.id));
  const rows: MpcSearchJobInsert[] = kept.map((job) => {
    const company = factsFor(job);
    const row = searchJobInsert(search, job, company);
    const facts = jobFacts.get(job.id);
    return {
      ...row,
      work_model: row.work_model || facts?.work_model || "",
      job_terms: mpcWithH1b(facts?.terms || MPC_EMPTY_JOB_TERMS, company ? mpcH1bHistory(company.h1b_counts, company.h1b_titles, now) : null),
    };
  });
  const companies: CompanyStageInput[] = kept.map((job) => {
    const company = factsFor(job);
    const domain = normalizeCompanyDomain(company?.domain || job.company_domain);
    return {
      key: companyStageKey(domain, String(job.company_id || "")),
      domain,
      facts: company
        ? {
            funding_stage: company.funding_stage_norm || company.funding_stage,
            ipo_status: company.ipo_status,
            company_type: company.company_type,
            company_size: company.company_size,
            is_agency: company.is_agency,
          }
        : null,
    };
  });
  return { rows, companies, complete };
}

// ---------- Company stages ----------

const STAGE_TTL_DAYS = 90;
const STAGE_RECHECK_DAYS = 7;
const DAY_MS = 86_400_000;
const FUNDING_DOMAIN_BATCH = 40;

type StageRow = { company_key: string; stage: string | null; state: MpcCompanyStage["state"]; source: string; evidence: string; as_of: string; resolved_at: string };

function stageFromRow(row: StageRow): MpcCompanyStage {
  return { stage: (row.stage || null) as MpcStage | null, state: row.state, source: row.source as MpcCompanyStage["source"], evidence: row.evidence, as_of: row.as_of };
}

async function latestRoundsByDomain(domains: string[]): Promise<Map<string, MpcFundingRoundInput>> {
  const out = new Map<string, MpcFundingRoundInput>();
  const unique = [...new Set(domains.filter(Boolean))];
  for (let i = 0; i < unique.length; i += FUNDING_DOMAIN_BATCH) {
    const batch = unique.slice(i, i + FUNDING_DOMAIN_BATCH);
    const rows = await wilburGet<{ company_domain: string | null; round_type: string | null; announced_at: string | null }>(
      `/rest/v1/funding_events?select=company_domain,round_type,announced_at&company_domain=in.${inList(batch)}&round_type=not.is.null&order=announced_at.desc&limit=${batch.length * 5}`
    );
    for (const row of rows) {
      const domain = String(row.company_domain || "").toLowerCase();
      if (domain && !out.has(domain)) out.set(domain, { round_type: row.round_type, announced_at: row.announced_at });
    }
  }
  return out;
}

export async function readCompanyStages(admin: Admin, keys: string[]): Promise<Map<string, MpcCompanyStage>> {
  const unique = [...new Set(keys.filter(Boolean))];
  const out = new Map<string, MpcCompanyStage>();
  for (let i = 0; i < unique.length; i += 200) {
    const { data, error } = await admin.from("mpc_company_stages").select("company_key,stage,state,source,evidence,as_of,resolved_at").in("company_key", unique.slice(i, i + 200));
    if (error) throw new Error(error.message);
    for (const row of (data ?? []) as StageRow[]) out.set(row.company_key, stageFromRow(row));
  }
  return out;
}

/** Resolves and caches stages missing or older than the TTL; a newer round since the last read also refreshes. */
async function resolveCompanyStages(admin: Admin, companies: CompanyStageInput[], now: Date): Promise<void> {
  const byKey = new Map<string, CompanyStageInput>();
  for (const company of companies) if (company.key && !byKey.has(company.key)) byKey.set(company.key, company);
  if (!byKey.size) return;
  const keys = [...byKey.keys()];
  const fresh = new Set<string>();
  const recheck = new Map<string, string>();
  for (let i = 0; i < keys.length; i += 200) {
    const { data, error } = await admin.from("mpc_company_stages").select("company_key,resolved_at").in("company_key", keys.slice(i, i + 200));
    if (error) throw new Error(error.message);
    for (const row of (data ?? []) as Array<{ company_key: string; resolved_at: string }>) {
      const age = now.getTime() - Date.parse(row.resolved_at);
      if (age < STAGE_TTL_DAYS * DAY_MS) {
        fresh.add(row.company_key);
        if (age > STAGE_RECHECK_DAYS * DAY_MS) recheck.set(row.company_key, row.resolved_at);
      }
    }
  }
  const rechecked = [...byKey.values()].filter((c) => recheck.has(c.key) && c.domain);
  const firstStale = [...byKey.values()].filter((c) => !fresh.has(c.key));
  if (!firstStale.length && !rechecked.length) return;
  let rounds = new Map<string, MpcFundingRoundInput>();
  try {
    rounds = await latestRoundsByDomain([...firstStale, ...rechecked].map((c) => c.domain));
  } catch (error) {
    logger.warn("mpc.funding_feed_failed", { error: (error as Error).message });
  }
  const raisedSince = rechecked.filter((c) => {
    const round = rounds.get(c.domain);
    return Boolean(round?.announced_at && round.announced_at > String(recheck.get(c.key)).slice(0, 10));
  });
  const stale = [...firstStale, ...raisedSince];
  const rows = stale.map((c) => {
    const stage = resolveMpcCompanyStage({ latestRound: rounds.get(c.domain) || null, company: c.facts, now });
    return { company_key: c.key, stage: stage.stage, state: stage.state, source: stage.source, evidence: stage.evidence, as_of: stage.as_of, resolved_at: now.toISOString() };
  });
  for (let i = 0; i < rows.length; i += 200) {
    const { error } = await admin.from("mpc_company_stages").upsert(rows.slice(i, i + 200), { onConflict: "company_key" });
    if (error) throw new Error(error.message);
  }
}

// ---------- Searches in the database ----------

/** Exact key first; else an existing search that already covers it; else a new one. */
async function findOrCreateSearch(admin: Admin, workspaceId: string, spec: MpcSharedSearchSpec): Promise<MpcSharedSearchRow> {
  const { data: exact, error } = await admin.from("mpc_shared_searches").select(SEARCH_COLUMNS).eq("workspace_id", workspaceId).eq("search_key", spec.key).maybeSingle();
  if (error) throw new Error(error.message);
  if (exact) return exact as MpcSharedSearchRow;
  const { data: sameMarket, error: marketError } = await admin
    .from("mpc_shared_searches")
    .select(SEARCH_COLUMNS)
    .eq("workspace_id", workspaceId)
    .eq("role_track", spec.track)
    .eq("market_kind", spec.market.kind)
    .eq("market_country", spec.market.country)
    .eq("metro_id", spec.market.kind === "metro" ? spec.market.metro_id : "")
    .neq("status", "archived");
  if (marketError) throw new Error(marketError.message);
  const covering = ((sameMarket ?? []) as MpcSharedSearchRow[]).find((row) => mpcSearchCovers(sharedSearchSpecFromRow(row), spec));
  if (covering) return covering;
  const { data: inserted, error: insertError } = await admin
    .from("mpc_shared_searches")
    .upsert({ ...sharedSearchInsertFromSpec(workspaceId, spec), status: "active" }, { onConflict: "workspace_id,search_key", ignoreDuplicates: true })
    .select(SEARCH_COLUMNS);
  if (insertError) throw new Error(insertError.message);
  if (inserted?.[0]) return inserted[0] as MpcSharedSearchRow;
  const { data: winner, error: winnerError } = await admin.from("mpc_shared_searches").select(SEARCH_COLUMNS).eq("workspace_id", workspaceId).eq("search_key", spec.key).single();
  if (winnerError) throw new Error(winnerError.message);
  return winner as MpcSharedSearchRow;
}

/** Points the candidate at exactly these searches; returns the ones dropped. */
async function setCandidateSearches(admin: Admin, workspaceId: string, candidateId: string, searchIds: string[]): Promise<string[]> {
  const wanted = [...new Set(searchIds.filter(Boolean))];
  const { data: current, error } = await admin.from("mpc_candidate_searches").select("search_id").eq("workspace_id", workspaceId).eq("candidate_id", candidateId);
  if (error) throw new Error(error.message);
  const have = new Set((current ?? []).map((row) => String(row.search_id)));
  const unlinked = [...have].filter((id) => !wanted.includes(id));
  const toAdd = wanted.filter((id) => !have.has(id));
  if (unlinked.length) {
    const { error: e } = await admin.from("mpc_candidate_searches").delete().eq("workspace_id", workspaceId).eq("candidate_id", candidateId).in("search_id", unlinked);
    if (e) throw new Error(e.message);
  }
  if (toAdd.length) {
    const { error: e } = await admin
      .from("mpc_candidate_searches")
      .upsert(toAdd.map((searchId) => ({ workspace_id: workspaceId, candidate_id: candidateId, search_id: searchId })), { onConflict: "candidate_id,search_id", ignoreDuplicates: true });
    if (e) throw new Error(e.message);
  }
  if (wanted.length) {
    const { error: e } = await admin.from("mpc_shared_searches").update({ status: "active", updated_at: new Date().toISOString() }).eq("workspace_id", workspaceId).in("id", wanted).eq("status", "paused");
    if (e) throw new Error(e.message);
  }
  return unlinked;
}

/** A search no looking candidate needs stops running. It keeps its jobs. */
export async function pauseSearchesWithoutCandidates(admin: Admin, workspaceId: string, searchIds: string[]): Promise<void> {
  const ids = [...new Set(searchIds.filter(Boolean))];
  if (!ids.length) return;
  const { data, error } = await admin.from("mpc_candidate_searches").select("search_id,candidate_id").eq("workspace_id", workspaceId).in("search_id", ids);
  if (error) throw new Error(error.message);
  const links = (data ?? []) as Array<{ search_id: string; candidate_id: string }>;
  const candidateIds = [...new Set(links.map((row) => String(row.candidate_id)))];
  const looking = new Set<string>();
  if (candidateIds.length) {
    const { data: rows, error: e } = await admin.from("mpc_candidates").select("id,status").eq("workspace_id", workspaceId).in("id", candidateIds);
    if (e) throw new Error(e.message);
    for (const row of rows ?? []) if (mpcCandidateIsLooking(String(row.status))) looking.add(String(row.id));
  }
  const stillUsed = new Set(links.filter((row) => looking.has(String(row.candidate_id))).map((row) => String(row.search_id)));
  const orphaned = ids.filter((id) => !stillUsed.has(id));
  if (!orphaned.length) return;
  const { error: e } = await admin.from("mpc_shared_searches").update({ status: "paused", updated_at: new Date().toISOString() }).eq("workspace_id", workspaceId).in("id", orphaned).eq("status", "active");
  if (e) throw new Error(e.message);
}

export type MpcSearchSync = { searches: MpcSharedSearchRow[]; note: string };

/**
 * Points a candidate at the workspace's shared searches for their profile, creating any that
 * don't exist yet, and runs the ones that never ran. A candidate who isn't looking keeps no
 * active searches. Never throws: matching must not fail a profile save.
 */
export async function syncCandidateSearches(args: { workspaceId: string; candidateId: string; admin?: Admin; runNew?: boolean }): Promise<MpcSearchSync> {
  const admin = args.admin ?? createAdminClient();
  try {
    const { data: cand } = await admin.from("mpc_candidates").select("id,status,title,profile").eq("workspace_id", args.workspaceId).eq("id", args.candidateId).single();
    if (!cand) return { searches: [], note: "" };
    const profile = cand.profile ? normalizeMpcCandidateProfile(cand.profile) : null;
    const looking = mpcCandidateIsLooking(String(cand.status));
    const specs = looking ? mpcSharedSearchSpecs(profile, String(cand.title || ""), MPC_SEARCH_OPTIONS) : [];
    const searches: MpcSharedSearchRow[] = [];
    for (const spec of specs) {
      const search = await findOrCreateSearch(admin, args.workspaceId, spec);
      if (!searches.some((row) => row.id === search.id)) searches.push(search);
    }
    // Off-market candidates keep their links (their page still shows what was found).
    if (looking) {
      const unlinked = await setCandidateSearches(admin, args.workspaceId, args.candidateId, searches.map((row) => row.id));
      await pauseSearchesWithoutCandidates(admin, args.workspaceId, unlinked);
    } else {
      const { data: links } = await admin.from("mpc_candidate_searches").select("search_id").eq("candidate_id", args.candidateId);
      await pauseSearchesWithoutCandidates(admin, args.workspaceId, (links ?? []).map((row) => String(row.search_id)));
    }
    if (args.runNew !== false) {
      for (const search of searches.filter((row) => !row.last_run_at)) await runSearch(admin, search);
    }
    return { searches, note: looking && !specs.length ? mpcNoSearchNote(profile, String(cand.title || ""), MPC_SEARCH_OPTIONS) : "" };
  } catch (error) {
    logger.warn("mpc.search_sync_failed", { candidateId: args.candidateId, error: (error as Error).message });
    return { searches: [], note: "Matching couldn't be set up for this candidate." };
  }
}

// ---------- Running searches ----------

export type MpcSearchRunResult = { search_id: string; ok: boolean; found: number; added: number; error?: string };

async function recordRun(admin: Admin, searchId: string, result: { ok: boolean; jobs: number; error?: string; ranAt: Date }) {
  const patch: Record<string, unknown> = {
    last_run_status: result.ok ? "ok" : "error",
    last_run_error: result.ok ? "" : String(result.error || "").slice(0, 500),
    last_run_jobs: result.jobs,
    updated_at: new Date().toISOString(),
  };
  // A failed run doesn't advance, so the next sweep retries it.
  if (result.ok) patch.last_run_at = result.ranAt.toISOString();
  const { error } = await admin.from("mpc_shared_searches").update(patch).eq("id", searchId);
  if (error) throw new Error(error.message);
}

async function storedJobFacts(admin: Admin, searchId: string): Promise<Map<string, MpcStoredJobFacts & { company_size: string }>> {
  const { data, error } = await admin.from("mpc_search_jobs").select("warehouse_job_id,work_model,job_terms,company_size").eq("search_id", searchId).limit(5000);
  if (error) throw new Error(error.message);
  const out = new Map<string, MpcStoredJobFacts & { company_size: string }>();
  for (const row of (data ?? []) as Array<{ warehouse_job_id: string; work_model: string | null; job_terms: unknown; company_size: string | null }>) {
    out.set(row.warehouse_job_id, { terms: readMpcJobTerms(row.job_terms), work_model: String(row.work_model || ""), company_size: String(row.company_size || "") });
  }
  return out;
}

export async function runSearch(admin: Admin, search: MpcSharedSearchRow, now: Date = new Date()): Promise<MpcSearchRunResult> {
  try {
    const stored = await storedJobFacts(admin, search.id);
    const { rows, companies, complete } = await fetchSearchJobs(search, now);
    let added = 0;
    for (let i = 0; i < rows.length; i += 200) {
      const { data, error } = await admin
        .from("mpc_search_jobs")
        .upsert(rows.slice(i, i + 200), { onConflict: "search_id,warehouse_job_id", ignoreDuplicates: true })
        .select("id");
      if (error) throw new Error(error.message);
      added += data?.length ?? 0;
    }
    // Jobs stored before their pay, work model or size could be read get them now.
    for (const { warehouse_job_id, ...values } of mpcSearchJobFactUpdates(stored, rows)) {
      await admin.from("mpc_search_jobs").update(values).eq("search_id", search.id).eq("warehouse_job_id", warehouse_job_id);
    }
    const sizes = mpcSearchJobSizeUpdates([...stored].map(([warehouse_job_id, f]) => ({ warehouse_job_id, company_size: f.company_size })), rows);
    for (const [size, ids] of sizes) {
      for (let i = 0; i < ids.length; i += 200) {
        await admin.from("mpc_search_jobs").update({ company_size: size }).eq("search_id", search.id).in("warehouse_job_id", ids.slice(i, i + 200));
      }
    }
    // Age out of the window; on a complete read also drop jobs no longer posted.
    const { data: existing, error: existingError } = await admin.from("mpc_search_jobs").select("id,warehouse_job_id,date_posted,first_seen_at").eq("search_id", search.id);
    if (existingError) throw new Error(existingError.message);
    const drop = mpcSearchJobIdsToDrop(existing ?? [], complete ? rows.map((row) => row.warehouse_job_id) : null, now);
    for (let i = 0; i < drop.length; i += 200) {
      const { error } = await admin.from("mpc_search_jobs").delete().in("id", drop.slice(i, i + 200));
      if (error) throw new Error(error.message);
    }
    await resolveCompanyStages(admin, companies, now);
    await recordRun(admin, search.id, { ok: true, jobs: rows.length, ranAt: now });
    return { search_id: search.id, ok: true, found: rows.length, added };
  } catch (error) {
    const message = (error as Error).message;
    logger.warn("mpc.search_run_failed", { searchId: search.id, error: message });
    await recordRun(admin, search.id, { ok: false, jobs: 0, error: message, ranAt: now }).catch(() => undefined);
    return { search_id: search.id, ok: false, found: 0, added: 0, error: message };
  }
}

/** Daily sweep: active searches with a candidate that haven't run in ~a day, oldest first, until the deadline. */
export async function runDueSearches(opts: { deadline: number; admin?: Admin; now?: Date; limit?: number }): Promise<MpcSearchRunResult[]> {
  const admin = opts.admin ?? createAdminClient();
  const now = opts.now ?? new Date();
  const olderThan = new Date(now.getTime() - 20 * 60 * 60 * 1000).toISOString();
  const { data, error } = await admin
    .from("mpc_shared_searches")
    .select(SEARCH_COLUMNS)
    .eq("status", "active")
    .or(`last_run_at.is.null,last_run_at.lt.${olderThan}`)
    .order("last_run_at", { ascending: true, nullsFirst: true })
    .limit(opts.limit ?? 50);
  if (error) throw new Error(error.message);
  const due = (data ?? []) as MpcSharedSearchRow[];
  if (!due.length) return [];
  const { data: links } = await admin.from("mpc_candidate_searches").select("search_id").in("search_id", due.map((row) => row.id));
  const used = new Set((links ?? []).map((row) => String(row.search_id)));
  const { data: enabled } = await admin.from("workspace_settings").select("workspace_id").eq("mpc_enabled", true);
  const on = new Set((enabled ?? []).map((row) => String(row.workspace_id)));
  const results: MpcSearchRunResult[] = [];
  for (const search of due) {
    if (Date.now() > opts.deadline) break;
    if (!used.has(search.id) || !on.has(search.workspace_id)) continue;
    results.push(await runSearch(admin, search, now));
  }
  return results;
}

// ---------- One candidate's matches ----------

export type MpcCandidateMatches = {
  matches: MpcDashboardMatch[];
  searches: Array<Pick<MpcSharedSearchRow, "id" | "role_kind" | "role_family" | "role_title" | "role_track" | "market_kind" | "metro_label" | "status" | "last_run_at" | "last_run_status" | "last_run_error" | "last_run_jobs">>;
  /** Roles in the target window (open 21 to 50 days). */
  jobs: number;
  /** Younger roles, stored until they reach 21 days. */
  newer: number;
};

/** The candidate's shared searches' live jobs, filtered and ranked for them (rules only; the AI judge comes next). */
/** The candidate's searches and their live jobs (one row per posting), with company stages. */
export async function loadCandidateJobs(admin: Admin, workspaceId: string, candidateId: string) {
  const { data: links, error } = await admin.from("mpc_candidate_searches").select("search_id").eq("workspace_id", workspaceId).eq("candidate_id", candidateId);
  if (error) throw new Error(error.message);
  const ids = (links ?? []).map((row) => String(row.search_id));
  if (!ids.length) return { searches: [] as MpcSharedSearchRow[], jobs: [] as MpcRankableSearchJob[], newer: 0, stages: new Map<string, MpcCompanyStage>() };
  const [{ data: searches, error: searchError }, { data: jobs, error: jobError }] = await Promise.all([
    admin.from("mpc_shared_searches").select(SEARCH_COLUMNS).eq("workspace_id", workspaceId).in("id", ids),
    admin.from("mpc_search_jobs").select(JOB_COLUMNS).eq("workspace_id", workspaceId).in("search_id", ids).order("date_posted", { ascending: false, nullsFirst: false }).limit(2000),
  ]);
  if (searchError) throw new Error(searchError.message);
  if (jobError) throw new Error(jobError.message);
  const now = new Date();
  // The same posting can sit in two of the candidate's searches.
  const byJob = new Map<string, MpcRankableSearchJob>();
  for (const job of (jobs ?? []) as MpcRankableSearchJob[]) {
    if (mpcSearchJobIsLive(job, now) && !byJob.has(job.warehouse_job_id)) byJob.set(job.warehouse_job_id, job);
  }
  // Only roles open 21 to 50 days are matched; younger ones are kept and count as coming up.
  const live = [...byJob.values()];
  const target = live.filter((job) => mpcSearchJobInTargetWindow(job, now));
  const stages = await readCompanyStages(admin, target.map((job) => companyStageKey(job.company_domain, job.warehouse_company_id)));
  return { searches: (searches ?? []) as MpcSharedSearchRow[], jobs: target, newer: live.length - target.length, stages };
}

/** The candidate's shared searches' live jobs, filtered and ranked for them, with the AI judge's verdicts where it has read the job. */
export async function candidateMatches(args: {
  workspaceId: string;
  candidateId: string;
  profile: MpcCandidateProfile | null;
  judgments?: Map<string, MpcMatchJudgment>;
  admin?: Admin;
  limit?: number;
}): Promise<MpcCandidateMatches> {
  const admin = args.admin ?? createAdminClient();
  const { searches, jobs, newer, stages } = await loadCandidateJobs(admin, args.workspaceId, args.candidateId);
  if (!searches.length) return { matches: [], searches: [], jobs: 0, newer: 0 };
  const ranked = rankMpcSearchJobs({ profile: args.profile, jobs, stages, judgments: args.judgments, limit: args.limit ?? 200 });
  const searchById = new Map(searches.map((s) => [s.id, s]));
  const jobByKey = new Map(jobs.map((j) => [mpcMatchKey(j.listing_url, j.company_name, j.title), j]));
  const matches = ranked.map((m) => {
    const job = jobByKey.get(m.key);
    return job ? { ...m, hm_key: mpcHmKey(job, searchById) } : m;
  });
  return { matches, searches, jobs: jobs.length, newer };
}
