import { matchesCompanySizeFilter, parseHeadcountRange } from "@/lib/mpc/shared/company-sizes";
import {
  mpcWantDisqualifies,
  mpcWantIsOpen,
  type MpcCandidateProfile,
  type MpcFact,
  type MpcLevel,
  type MpcOpenableWant,
  type MpcStage,
  type MpcWorkModel,
} from "@/lib/mpc/candidateProfile";
import { mpcCandidateRoleFamilies } from "@/lib/mpc/candidateRoleFamilies";
import { companyIndustryFit, industryWantKey, matchedIndustries, type IndustryVerdicts } from "@/lib/mpc/industryMatch";
import {
  mpcAnnualFloor,
  mpcAnnualPay,
  mpcSameCurrency,
  type MpcJobTerms,
} from "@/lib/mpc/jobTerms";
import { MPC_RIGHT_TO_WORK_LABELS } from "@/lib/mpc/sponsorship";
import {
  isSalesFamily,
  isSoftwareFamily,
  mpcCandidateSalesKind,
  mpcJobSalesKind,
  mpcTitleIsPartTime,
  mpcTitleIsSoftwareWork,
  mpcTitleNamesOtherRegion,
} from "@/lib/mpc/roleKind";

/**
 * Candidate-specific checks on a job from a shared search. Dealbreakers drop a job only on
 * a known candidate fact and a known job fact; anything unknown passes. Preference misses
 * (industry, size, stage, work model) stay on the board in Disqualified; they never mix
 * into the qualified list, unless the want is marked "preference only" (wants.*_open,
 * mpcWantIsOpen): then a miss is neither a risk nor a disqualifier, and a remote-only want
 * no longer drops an office job. Among qualified jobs, recruiter criterion order ranks them
 * (known-good > unknown > known-bad), per mpc-matching-model.md.
 */

export type MpcMatchJob = {
  title: string;
  company_name: string;
  work_model: string;
  experience_level: string;
  industries: string[];
  company_size: string;
  stage: MpcStage | null;
  /** Where the job is posted ("Maplewood, New Jersey"). */
  location?: string;
  terms?: MpcJobTerms;
  /**
   * Posting URL when this is an open role. Empty string means speculative (no JD yet).
   * Omitted in tests defaults to an open role so existing scores stay unchanged.
   */
  job_url?: string;
  /**
   * The title is the role the candidate wants, assumed for a company with no posting (a
   * joiner, a new hiring manager, a raise), not one read from a job. Title and level still
   * set the baseline but aren't shown as reasons: they'd read the same on every such row.
   */
  title_assumed?: boolean;
};

/** Below: the top of the band is under 90% of their floor. Near: under the floor, within 10%. */
export type MpcPayFit = "above" | "spans" | "near" | "below" | "unknown";

/** Job pay against the candidate's floor, both annualised; unknown on either side is unknown. */
export function mpcPayFit(profile: MpcCandidateProfile, job: MpcMatchJob): MpcPayFit {
  const floor = mpcAnnualFloor(factValue(profile.logistics.salary_floor));
  const band = mpcAnnualPay(job.terms?.pay ?? null);
  if (!floor || !band || !mpcSameCurrency(floor.currency, band.currency)) return "unknown";
  const top = band.max ?? band.min;
  if (top === null) return "unknown";
  if (top < floor.amount * 0.9) return "below";
  if (top < floor.amount) return "near";
  if ((band.min ?? top) >= floor.amount) return "above";
  return "spans";
}


export { industriesOverlap, overlappingIndustry } from "@/lib/mpc/industryMatch";

export type MpcPreferenceFit = "good" | "unknown" | "bad";

export type MpcMatchCheck = {
  keep: boolean;
  /** Why a job was dropped, for logs and tests; never shown as a filter to the recruiter. */
  dropped: string;
  preferences: { stage: MpcPreferenceFit; industry: MpcPreferenceFit; size: MpcPreferenceFit; work_model: MpcPreferenceFit };
  /** Higher sorts first; only preferences move it. */
  preference_score: number;
  /** The wanted industry the company is in, in the candidate's words (for "Wants biotech"). */
  industry_matched?: string;
  /**
   * They want only certain industries and nothing could place this company (no labels the
   * rules know, no AI answer): disqualified as "Industry not confirmed" until the AI says "in".
   */
  industry_unconfirmed?: boolean;
};

/**
 * Seniority bands, not titles: "Staff" at one company is "Senior" at another, so every
 * senior individual-contributor title sits in one band. Same band = same level.
 */
export const LEVEL_RANK: Record<MpcLevel, number> = {
  intern: 0,
  junior: 0,
  mid: 1,
  senior: 2,
  staff: 2,
  lead: 2,
  principal: 2,
  manager: 3,
  director: 4,
  vp: 5,
  c_level: 5,
};

export const MPC_LEVEL_BAND_LABELS = ["Entry", "Mid", "Senior IC", "Manager", "Director", "Executive"] as const;

export function mpcLevelBandLabel(level: MpcLevel): string {
  return MPC_LEVEL_BAND_LABELS[LEVEL_RANK[level]] || "";
}

/** Two or more bands apart is too senior or too junior. */
const LEVEL_BAND = 2;

const IN_PROCESS_CONFLICTS = new Set([
  "applied",
  "interviewing",
  "offer",
  "rejected",
  "submitted",
  "pitched",
  "declined",
]);

function knownValue<T>(fact: MpcFact<T> | undefined): T | null {
  return fact && fact.state === "known" ? (fact.value ?? null) : null;
}

/** Known or inferred: for preferences, where an inferred value is still the best guess. */
function factValue<T>(fact: MpcFact<T> | undefined): T | null {
  return fact && fact.state !== "unknown" ? (fact.value ?? null) : null;
}

export function normalizeCompanyName(value: string): string {
  return String(value || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/\b(inc|llc|ltd|limited|corp|corporation|co|gmbh|plc|technologies|labs|hq)\b\.?/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Level the job title states. Bare titles ("Account Executive") are unknown, not mid. */
export function mpcJobLevel(title: string, experienceLevel = ""): MpcLevel | null {
  const t = ` ${String(title || "").toLowerCase().replace(/[^a-z0-9]+/g, " ")} `;
  if (/ (chief|cto|ceo|cfo|coo|cro|cmo|cpo|ciso) /.test(t)) return "c_level";
  if (/ (svp|evp|vp|vice president) /.test(t)) return "vp";
  if (/ (director|head of) /.test(t)) return "director";
  if (/ intern(ship)? /.test(t)) return "intern";
  if (/ (principal|distinguished) /.test(t)) return "principal";
  if (/ staff /.test(t)) return "staff";
  if (/ (senior|sr) /.test(t) || / iii /.test(t)) return "senior";
  if (/ lead /.test(t)) return "lead";
  if (/ (junior|jr|entry level|early career|new grad|graduate|associate) /.test(t) || / i /.test(t)) return "junior";
  if (/ ii /.test(t)) return "mid";
  const jobo = String(experienceLevel || "").toLowerCase();
  if (jobo === "intern") return "intern";
  if (jobo === "senior") return "senior";
  if (jobo === "lead") return "lead";
  if (jobo === "executive") return "vp";
  return null;
}

function jobWorkModel(raw: string): MpcWorkModel | null {
  const t = String(raw || "").toLowerCase().replace(/[^a-z]/g, "");
  if (t === "remote") return "remote";
  if (t === "hybrid") return "hybrid";
  if (t === "onsite" || t === "inoffice" || t === "office") return "onsite";
  return null;
}

function preferenceFit(wanted: unknown[] | null, actualKnown: boolean, matches: () => boolean): MpcPreferenceFit {
  if (!wanted || !wanted.length || !actualKnown) return "unknown";
  return matches() ? "good" : "bad";
}

const FIT_SCORE: Record<MpcPreferenceFit, number> = { good: 1, unknown: 0, bad: -1 };

export type MpcMatchExtras = {
  /** Normalized or raw company names already submitted for this candidate. */
  submittedCompanies?: Iterable<string>;
  /**
   * The AI industry check's answers for this job's company (it read what the company does).
   * They override the industry labels for each want they answer, including Avoid.
   */
  industryVerdicts?: IndustryVerdicts;
};

/**
 * The industries worth the AI industry check for this candidate: wanted ones only when a miss
 * can disqualify (a preference only ranks, and the labels do for that), plus every Avoid.
 */
export function mpcIndustriesForAiCheck(profile: MpcCandidateProfile | null): { wanted: string[]; avoid: string[]; all: string[] } {
  if (!profile) return { wanted: [], avoid: [], all: [] };
  const wanted = mpcWantDisqualifies(profile, "industry") ? (factValue(profile.wants.industries) || []).filter((v) => v.trim()) : [];
  const avoid = (knownValue(profile.wants.industries_avoid) || []).filter((v) => v.trim());
  const all = [...new Map([...wanted, ...avoid].map((want) => [industryWantKey(want), want.trim()])).values()];
  return { wanted, avoid, all };
}

export function checkMpcMatch(
  profile: MpcCandidateProfile | null,
  job: MpcMatchJob,
  extras: MpcMatchExtras = {}
): MpcMatchCheck {
  const drop = (reason: string): MpcMatchCheck => ({
    keep: false,
    dropped: reason,
    preferences: { stage: "unknown", industry: "unknown", size: "unknown", work_model: "unknown" },
    preference_score: 0,
  });
  // Staffing firms never reach new matches (sharedSearchRunner); one a recruiter marked
  // staffing after the fact drops off here too.
  if (job.stage === "agency") return drop("staffing company");

  if (!profile) {
    return { ...drop(""), keep: true };
  }

  const company = normalizeCompanyName(job.company_name);
  if (company) {
    if (normalizeCompanyName(profile.current_company) === company) return drop("current employer");
    const conflict = profile.companies_in_process.find(
      (entry) => IN_PROCESS_CONFLICTS.has(entry.status) && normalizeCompanyName(entry.company) === company
    );
    if (conflict) return drop(`already ${conflict.status} at this company`);
    const submitted = extras.submittedCompanies
      ? new Set([...extras.submittedCompanies].map(normalizeCompanyName).filter(Boolean))
      : null;
    if (submitted?.has(company)) return drop("already submitted to this company");
  }

  const candidateLevel = knownValue(profile.level);
  const jobLevel = mpcJobLevel(job.title, job.experience_level);
  if (candidateLevel && jobLevel) {
    const gap = LEVEL_RANK[jobLevel] - LEVEL_RANK[candidateLevel];
    if (gap >= LEVEL_BAND) return drop("level too senior");
    if (-gap >= LEVEL_BAND && !knownValue(profile.move.step_down_reason)) return drop("level too junior");
  }
  const likelyLevel = factValue(profile.level);
  if (likelyLevel && LEVEL_RANK[likelyLevel] >= LEVEL_RANK.mid && mpcTitleIsPartTime(job.title)) {
    return drop("part-time");
  }

  const families = mpcCandidateRoleFamilies(profile);
  if (families.length && families.every(isSoftwareFamily) && !mpcTitleIsSoftwareWork(job.title)) {
    return drop("not software work");
  }
  const salesKind = mpcCandidateSalesKind(profile);
  if (salesKind === "software") {
    const jobKind = mpcJobSalesKind(job);
    if (jobKind === "consumer") return drop("consumer sales");
    if (jobKind === "agency") return drop("agency account work");
  }
  if (
    job.location &&
    mpcTitleNamesOtherRegion({
      title: job.title,
      jobLocation: job.location,
      wantedLocations: factValue(profile.wants.locations) || [],
    })
  ) {
    return drop("title is for another region");
  }

  const wantedWork = mpcWantDisqualifies(profile, "work_model") ? factValue(profile.wants.work_model) || [] : [];
  const workModel = jobWorkModel(job.work_model);
  if (
    wantedWork.length &&
    workModel &&
    wantedWork.every((model) => model === "remote") &&
    workModel !== "remote"
  ) {
    return drop("remote only");
  }

  // Same matcher as wanted industries, so avoiding "fintech" drops a "Banking" company, and the
  // AI's answer (avoiding "crypto" drops a miner whose labels say "Electronics").
  const avoid = knownValue(profile.wants.industries_avoid) || [];
  const industryFacts = { industries: job.industries, categories: [] };
  if (avoid.length && companyIndustryFit(avoid, industryFacts, extras.industryVerdicts) === "in") {
    return drop("industry they avoid");
  }

  // A stated visa need drops a posting that refuses; an inferred one only ranks it down (matchScore).
  if (knownValue(profile.logistics.needs_sponsorship) === true) {
    const flag = (job.terms?.flags || [])[0];
    if (flag) return drop(MPC_RIGHT_TO_WORK_LABELS[flag]);
  }
  // Sales bands are often base while the floor may be OTE, so a low band is a risk there, not a drop.
  if (
    profile.logistics.salary_floor.state === "known" &&
    !families.some(isSalesFamily) &&
    mpcPayFit(profile, job) === "below"
  ) {
    return drop("pays below their floor");
  }

  const wantedStages = factValue(profile.wants.stages);
  const wantedIndustries = factValue(profile.wants.industries);
  const wantedSizes = factValue(profile.wants.company_sizes);
  const preferredWork = factValue(profile.wants.work_model);
  // Same matcher as the signal company list, so "Fintech" finds a "Banking" company on both
  // paths. A want the job's industry names can't answer ("dev tools") is unknown, not a miss.
  const judged = Boolean(wantedIndustries?.some((want) => extras.industryVerdicts?.has(industryWantKey(want))));
  const industryFit =
    wantedIndustries?.length && (job.industries.length || judged)
      ? companyIndustryFit(wantedIndustries, industryFacts, extras.industryVerdicts)
      : "unknown";
  const industryMiss: MpcPreferenceFit = industryFit === "in" ? "good" : industryFit === "out" ? "bad" : "unknown";
  // A want marked "preference only" still lifts a match; a miss is not held against the job.
  const orOpen = (fit: MpcPreferenceFit, want: MpcOpenableWant): MpcPreferenceFit =>
    fit === "bad" && mpcWantIsOpen(profile, want) ? "unknown" : fit;
  const preferences = {
    stage: orOpen(
      preferenceFit(wantedStages, Boolean(job.stage), () => Boolean(job.stage && wantedStages?.includes(job.stage))),
      "stage"
    ),
    industry: orOpen(industryMiss, "industry"),
    size: orOpen(
      preferenceFit(wantedSizes, Boolean(parseHeadcountRange(job.company_size)), () =>
        matchesCompanySizeFilter(wantedSizes || [], job.company_size)
      ),
      "company_size"
    ),
    work_model: orOpen(
      preferenceFit(preferredWork, Boolean(workModel), () => Boolean(workModel && preferredWork?.includes(workModel))),
      "work_model"
    ),
  };
  const preference_score = Object.values(preferences).reduce((sum, fit) => sum + FIT_SCORE[fit], 0);
  const industry_matched =
    industryFit === "in" ? matchedIndustries(wantedIndustries || [], industryFacts, extras.industryVerdicts)[0] : undefined;
  const industry_unconfirmed = Boolean(wantedIndustries?.length) && industryFit === "unknown" && mpcWantDisqualifies(profile, "industry");
  return {
    keep: true,
    dropped: "",
    preferences,
    preference_score,
    ...(industry_matched ? { industry_matched } : {}),
    ...(industry_unconfirmed ? { industry_unconfirmed } : {}),
  };
}
