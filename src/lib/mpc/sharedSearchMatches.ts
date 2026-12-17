import { WAREHOUSE_REMOTE_JOB_SEARCH_ENABLED } from "@/lib/mpc/shared/warehouse-search-policy";
import { mpcJobIsRemote } from "@/lib/mpc/remoteRoles";
import { MPC_STAGE_LABELS, type MpcCandidateProfile } from "@/lib/mpc/candidateProfile";
import { MPC_UNKNOWN_COMPANY_STAGE, mpcPlausibleCompanyStage, type MpcCompanyStage } from "@/lib/mpc/companyStage";
import { mpcMatchKey, type MpcDashboardMatch } from "@/lib/mpc/dashboard-match";
import { readMpcJobTerms } from "@/lib/mpc/jobTerms";
import {
  MPC_INDUSTRY_UNCONFIRMED,
  compareMpcRanked,
  mpcCriterionFits,
  mpcMatchPriorityKey,
  mpcPreferenceDisqualifyReasons,
} from "@/lib/mpc/matchCriteria";
import { mpcAgreedCompanySize } from "@/lib/mpc/companySize";
import { usableIndustryVerdicts, type CompanyIndustryAnswers } from "@/lib/mpc/industryFit";
import { industryWantKey } from "@/lib/mpc/industryMatch";
import { checkMpcMatch, type MpcMatchJob } from "@/lib/mpc/matchFilter";
import { mpcSubmittedCompanyNames, type MpcSubmission } from "@/lib/mpc/submissions";
import { applyMpcJudgment, MPC_JUDGE_SHORTLIST, type MpcMatchJudgment } from "@/lib/mpc/matchJudge";
import { scoreMpcMatch, type MpcMatchScore } from "@/lib/mpc/matchScore";
import { companyStageKey } from "@/lib/mpc/sharedSearchPlan";

export type MpcRankableSearchJob = {
  warehouse_job_id: string;
  title: string;
  company_name: string;
  company_domain: string;
  company_linkedin_url: string;
  company_logo_url: string;
  warehouse_company_id: string;
  listing_url: string;
  location_label: string;
  work_model: string;
  experience_level: string;
  industries: string[];
  company_size: string;
  date_posted: string | null;
  first_seen_at: string;
  job_terms?: unknown;
  /** The shared search that found it (a posting in two searches keeps the first). */
  search_id?: string;
};

type Entry = {
  job: MpcRankableSearchJob;
  key: string;
  stage: MpcCompanyStage;
  companyKey: string;
  preference: number;
  score: MpcMatchScore;
  posted: string;
  disqualified_reasons: string[];
  priority_key: number[];
};

type CompanyFacts = { industries: string[]; company_size: string };

function companyNameKey(name: string): string {
  return `name:${name.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()}`;
}

/**
 * Whose AI industry answer a posting uses: the company's domain (the same key signal
 * companies use, so an answer serves both), else its warehouse id, else its name.
 */
export function mpcIndustryCompanyKey(
  job: Pick<MpcRankableSearchJob, "company_name" | "company_domain" | "warehouse_company_id">
): string {
  return companyStageKey(job.company_domain, job.warehouse_company_id) || (job.company_name.trim() ? companyNameKey(job.company_name) : "");
}

/**
 * Industry and size are facts about the company, but each posting carries its own copy, and
 * many come from a feed with none. Pool them per company (by domain or warehouse id, and by
 * name) so every role at a company gets the same industry and size answer. Otherwise a
 * posting with no industry reads as "unknown" and stays qualified while its sibling with the
 * company's real industry is disqualified.
 */
export function mpcPooledCompanyFacts(
  jobs: ReadonlyArray<Pick<MpcRankableSearchJob, "company_name" | "company_domain" | "warehouse_company_id" | "industries" | "company_size">>
): (job: Pick<MpcRankableSearchJob, "company_name" | "company_domain" | "warehouse_company_id">) => CompanyFacts {
  const pools = new Map<string, { industries: Set<string>; sizes: Set<string> }>();
  const keysOf = (job: Pick<MpcRankableSearchJob, "company_name" | "company_domain" | "warehouse_company_id">) =>
    [companyStageKey(job.company_domain, job.warehouse_company_id), job.company_name.trim() ? companyNameKey(job.company_name) : ""].filter(Boolean);
  for (const job of jobs) {
    for (const key of keysOf(job)) {
      const pool = pools.get(key) || { industries: new Set<string>(), sizes: new Set<string>() };
      for (const industry of job.industries || []) if (industry.trim()) pool.industries.add(industry.trim());
      if (job.company_size?.trim()) pool.sizes.add(job.company_size.trim());
      pools.set(key, pool);
    }
  }
  return (job) => {
    const industries = new Set<string>();
    const sizes = new Set<string>();
    for (const key of keysOf(job)) {
      const pool = pools.get(key);
      if (!pool) continue;
      pool.industries.forEach((industry) => industries.add(industry));
      pool.sizes.forEach((size) => sizes.add(size));
    }
    // Postings can carry different sizes for one company (each copied from the warehouse record
    // it was linked to). Only what they agree on counts (companySize.ts); a gap is unknown.
    return { industries: [...industries].slice(0, 12), company_size: mpcAgreedCompanySize([...sizes]) };
  };
}

/** One company the AI industry check reads for a candidate's job posts. */
export type MpcIndustryCheckTarget = { key: string; domain: string; name: string; industries: string[] };

/**
 * The distinct companies behind a candidate's postings, most postings first, then newest, so a
 * run that stops at its cap has read the companies that fill the most of the list.
 */
export function mpcIndustryCheckTargets(jobs: MpcRankableSearchJob[]): MpcIndustryCheckTarget[] {
  const facts = mpcPooledCompanyFacts(jobs);
  const byKey = new Map<string, MpcIndustryCheckTarget & { postings: number; newest: string }>();
  for (const job of jobs) {
    const key = mpcIndustryCompanyKey(job);
    if (!key) continue;
    const posted = job.date_posted || job.first_seen_at || "";
    const current = byKey.get(key);
    if (current) {
      current.postings += 1;
      if (posted > current.newest) current.newest = posted;
      continue;
    }
    byKey.set(key, {
      key,
      domain: job.company_domain.trim().toLowerCase(),
      name: job.company_name.trim(),
      industries: facts(job).industries,
      postings: 1,
      newest: posted,
    });
  }
  return [...byKey.values()]
    .sort((a, b) => b.postings - a.postings || b.newest.localeCompare(a.newest))
    .map(({ key, domain, name, industries }) => ({ key, domain, name, industries }));
}

/**
 * The AI's industry answers for one posting: the company check's (it read the company), else
 * the judge's (it read the posting; one answer for all their wanted industries), else none and
 * the labels decide. Whether "out" disqualifies is up to the "Can disqualify" switch
 * (mpcWantDisqualifies): on a preference it only ranks lower.
 */
export function mpcJobIndustryVerdicts(
  profile: MpcCandidateProfile | null,
  companyAnswers: Parameters<typeof usableIndustryVerdicts>[0],
  judgment: MpcMatchJudgment | undefined
): Map<string, "in" | "out"> {
  const verdicts = usableIndustryVerdicts(companyAnswers);
  const judged = judgment?.industry?.fit;
  const wanted = profile?.wants.industries.state === "unknown" ? [] : profile?.wants.industries.value || [];
  if (!judged || !wanted.length) return verdicts;
  const keys = wanted.map(industryWantKey).filter(Boolean);
  if (keys.some((key) => verdicts.has(key))) return verdicts;
  for (const key of keys) verdicts.set(key, judged);
  return verdicts;
}

/** Drops known dealbreakers and repeat postings, and scores the rest with the rules. */
function scoredEntries(args: {
  profile: MpcCandidateProfile | null;
  jobs: MpcRankableSearchJob[];
  stages: Map<string, MpcCompanyStage>;
  submittedCompanies?: Iterable<string>;
  /** Saved AI industry answers by mpcIndustryCompanyKey. */
  industryAnswers?: CompanyIndustryAnswers;
  /**
   * The AI judge's verdicts by warehouse job id. Its industry answer stands in where the
   * company check has none. Left out for the shortlist, so verdicts never change which jobs
   * get judged.
   */
  judgments?: Map<string, MpcMatchJudgment>;
}): Entry[] {
  const seen = new Set<string>();
  const out: Entry[] = [];
  const companyFacts = mpcPooledCompanyFacts(args.jobs);
  for (const job of args.jobs) {
    // Like Monitor Jobs: remote listings stay out until the product turns remote search back on.
    if (!WAREHOUSE_REMOTE_JOB_SEARCH_ENABLED && mpcJobIsRemote(job)) continue;
    const key = mpcMatchKey(job.listing_url, job.company_name, job.title);
    // One opening is often posted once per nearby town, each with its own link.
    const roleKey = mpcMatchKey("", job.company_name.trim(), job.title.trim());
    const idKey = `id:${job.warehouse_job_id}`;
    if (seen.has(key) || seen.has(roleKey) || seen.has(idKey)) continue;
    seen.add(key);
    seen.add(roleKey);
    seen.add(idKey);
    const companyKey = companyStageKey(job.company_domain, job.warehouse_company_id);
    const facts = companyFacts(job);
    const stage = mpcPlausibleCompanyStage(args.stages.get(companyKey) || MPC_UNKNOWN_COMPANY_STAGE, facts.company_size);
    const matchJob: MpcMatchJob = {
      title: job.title,
      company_name: job.company_name,
      work_model: job.work_model,
      experience_level: job.experience_level,
      industries: facts.industries,
      company_size: facts.company_size,
      stage: stage.stage,
      location: job.location_label,
      terms: readMpcJobTerms(job.job_terms),
      job_url: job.listing_url,
    };
    const check = checkMpcMatch(args.profile, matchJob, {
      submittedCompanies: args.submittedCompanies,
      industryVerdicts: mpcJobIndustryVerdicts(
        args.profile,
        args.industryAnswers?.get(mpcIndustryCompanyKey(job)),
        args.judgments?.get(job.warehouse_job_id)
      ),
    });
    if (!check.keep) continue;
    const fits = mpcCriterionFits(args.profile, matchJob, check);
    out.push({
      job,
      key,
      stage,
      companyKey,
      preference: check.preference_score,
      score: scoreMpcMatch(args.profile, matchJob, check),
      posted: job.date_posted || job.first_seen_at || "",
      disqualified_reasons: mpcPreferenceDisqualifyReasons(args.profile, check, matchJob),
      priority_key: mpcMatchPriorityKey(args.profile?.match_priority, fits),
    });
  }
  return out;
}

const byScore = (a: { score: number; posted: string }, b: { score: number; posted: string }) =>
  b.score - a.score || b.posted.localeCompare(a.posted);

type RankedEntry = { disqualified: boolean; priority_key: number[]; score: number; posted: string };

function byQualifiedThenPriority(a: RankedEntry, b: RankedEntry) {
  if (a.disqualified !== b.disqualified) return a.disqualified ? 1 : -1;
  const ranked = compareMpcRanked(
    { fit: a.score, priority_key: a.priority_key },
    { fit: b.score, priority_key: b.priority_key }
  );
  return ranked || b.posted.localeCompare(a.posted);
}

/**
 * The jobs the AI judge reads: the top of the rule ranking among qualified roles. Judged on
 * rule score alone so the shortlist doesn't move as verdicts arrive.
 */
export function mpcJudgeShortlist(args: {
  profile: MpcCandidateProfile | null;
  jobs: MpcRankableSearchJob[];
  stages: Map<string, MpcCompanyStage>;
  industryAnswers?: CompanyIndustryAnswers;
  limit?: number;
}): Array<{ job: MpcRankableSearchJob; stage: string }> {
  if (!args.profile) return [];
  return scoredEntries(args)
    // An unconfirmed industry still gets judged: the judge reads the posting and can place it.
    .filter((entry) => !entry.disqualified_reasons.some((reason) => reason !== MPC_INDUSTRY_UNCONFIRMED))
    .map((entry) => ({ entry, score: entry.score.fit, posted: entry.posted }))
    .sort(byScore)
    .slice(0, args.limit ?? MPC_JUDGE_SHORTLIST)
    .map(({ entry }) => ({ job: entry.job, stage: entry.stage.stage ? MPC_STAGE_LABELS[entry.stage.stage] : "" }));
}

/**
 * One candidate's view of their shared searches' jobs: drop known dealbreakers, score by the
 * rules (matchScore.ts), add the AI judge's verdict where there is one, then order qualified
 * jobs by score band, recruiter criterion priority within the band, then fit, newest first on
 * a tie. Misses on stated wants stay on the list but sort after qualified jobs (Disqualified).
 */
export function rankMpcSearchJobs(args: {
  profile: MpcCandidateProfile | null;
  jobs: MpcRankableSearchJob[];
  stages: Map<string, MpcCompanyStage>;
  /** Judge verdicts by warehouse job id. */
  judgments?: Map<string, MpcMatchJudgment>;
  /** Live submissions; those companies are dropped from new matches. */
  submissions?: Map<string, MpcSubmission>;
  /** Saved AI industry answers by mpcIndustryCompanyKey; they override the industry labels. */
  industryAnswers?: CompanyIndustryAnswers;
  limit?: number;
}): MpcDashboardMatch[] {
  const submittedCompanies = args.submissions ? mpcSubmittedCompanyNames(args.submissions) : [];
  const ranked = scoredEntries({ ...args, submittedCompanies, judgments: args.judgments }).map((entry) => {
    const judgment = args.judgments?.get(entry.job.warehouse_job_id);
    const score = judgment ? applyMpcJudgment(entry.score, judgment) : entry.score;
    const match: MpcDashboardMatch = {
      key: entry.key,
      role_title: entry.job.title,
      job_url: entry.job.listing_url,
      job_location: entry.job.location_label,
      date_posted: entry.job.date_posted || "",
      company_name: entry.job.company_name,
      company_linkedin_url: entry.job.company_linkedin_url,
      company_logo_url: entry.job.company_logo_url,
      company_stage: entry.stage.stage ? MPC_STAGE_LABELS[entry.stage.stage] : "",
      company_key: entry.companyKey,
      preference_score: entry.preference,
      fit_score: score.fit,
      fit_label: score.label,
      why: score.why,
      judged: Boolean(judgment),
      hiring_managers: [],
      found_at: entry.job.first_seen_at,
      disqualified_reasons: entry.disqualified_reasons,
      priority_key: entry.priority_key,
    };
    return {
      match,
      score: score.fit,
      posted: entry.posted,
      disqualified: Boolean(entry.disqualified_reasons.length),
      priority_key: entry.priority_key,
    };
  });
  ranked.sort(byQualifiedThenPriority);
  return ranked.slice(0, args.limit ?? Infinity).map((entry) => entry.match);
}
