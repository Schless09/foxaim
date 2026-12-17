import { mpcCompanySizeMissIsClear } from "@/lib/mpc/companySize";
import {
  MPC_OPEN_WANT_FIELDS,
  MPC_STAGE_LABELS,
  mpcWantDisqualifies,
  mpcWantIsOpen,
  type MpcCandidateProfile,
  type MpcOpenableWant,
} from "@/lib/mpc/candidateProfile";
import {
  LEVEL_RANK,
  mpcJobLevel,
  mpcPayFit,
  type MpcMatchCheck,
  type MpcMatchJob,
  type MpcPreferenceFit,
} from "@/lib/mpc/matchFilter";
import { mpcFitBand, roleTitleCoverage } from "@/lib/mpc/matchScore";

/**
 * Ranking criteria the recruiter can reorder per candidate. Scores stay the same; the order
 * reshuffles the qualified list within each score band. Misses on a stated industry / size /
 * stage / work-model want still go to Disqualified regardless of order, unless the recruiter
 * switched that criterion to "preference only" (matchFilter turns that miss into "unknown").
 */
export const MPC_MATCH_CRITERIA = [
  "role",
  "level",
  "industry",
  "company_size",
  "stage",
  "work_model",
  "compensation",
] as const;

export type MpcMatchCriterion = (typeof MPC_MATCH_CRITERIA)[number];

export const MPC_MATCH_CRITERION_LABELS: Record<MpcMatchCriterion, string> = {
  role: "Role and skill set",
  level: "Seniority",
  industry: "Industry",
  company_size: "Company size",
  stage: "Company stage",
  work_model: "Remote / location",
  compensation: "Compensation",
};

/** A miss on a stated want here moves the company to Disqualified (mpcPreferenceDisqualifyReasons). */
export const MPC_DISQUALIFYING_CRITERIA: ReadonlySet<MpcMatchCriterion> = new Set<MpcMatchCriterion>([
  "industry",
  "company_size",
  "stage",
  "work_model",
]);

const isOpenableWant = (id: MpcMatchCriterion): id is MpcOpenableWant => id in MPC_OPEN_WANT_FIELDS;

/** The profile field behind a criterion's "Can disqualify" switch; null when it has none. */
export function mpcCriterionOpenField(id: MpcMatchCriterion) {
  return isOpenableWant(id) ? MPC_OPEN_WANT_FIELDS[id] : null;
}

/**
 * Whether a miss on this criterion sends a company to Disqualified for this candidate: what the
 * switch shows, so it never says "Can disqualify" while matching treats it as a preference (an
 * inferred want left at the default). With no want yet it shows the setting itself.
 */
export function mpcCriterionCanDisqualify(profile: MpcCandidateProfile | null, id: MpcMatchCriterion): boolean {
  if (!isOpenableWant(id) || mpcWantIsOpen(profile, id)) return false;
  return mpcWantDisqualifies(profile, id) || !mpcCriterionHasWant(profile, id);
}

function mpcCriterionHasWant(profile: MpcCandidateProfile | null, id: MpcOpenableWant): boolean {
  const wants = profile?.wants;
  if (!wants) return false;
  const fact = id === "industry" ? wants.industries : id === "company_size" ? wants.company_sizes : id === "stage" ? wants.stages : wants.work_model;
  return fact.state !== "unknown" && Array.isArray(fact.value) && fact.value.length > 0;
}

/** Default: skill set and seniority first, then the wants that usually decide a pitch. */
export const MPC_DEFAULT_MATCH_PRIORITY: MpcMatchCriterion[] = [...MPC_MATCH_CRITERIA];

const CRITERION_SET = new Set<string>(MPC_MATCH_CRITERIA);
const FIT_RANK: Record<MpcPreferenceFit, number> = { good: 1, unknown: 0, bad: -1 };

function isCriterion(value: string): value is MpcMatchCriterion {
  return CRITERION_SET.has(value);
}

/** Unique known ids, then any default the recruiter hasn't placed yet. */
export function normalizeMpcMatchPriority(raw: unknown): MpcMatchCriterion[] {
  const seen = new Set<MpcMatchCriterion>();
  const out: MpcMatchCriterion[] = [];
  const source = Array.isArray(raw) ? raw : [];
  for (const item of source) {
    const id = String(item || "").trim();
    if (!isCriterion(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  for (const id of MPC_DEFAULT_MATCH_PRIORITY) {
    if (seen.has(id)) continue;
    out.push(id);
  }
  return out;
}

/** "Only these industries" and nothing could place the company; the AI judge can still confirm it. */
export const MPC_INDUSTRY_UNCONFIRMED = "Industry not confirmed";

/**
 * Misses on a want that can disqualify (mpcWantDisqualifies): stated, or set to "Can
 * disqualify" by the recruiter. Any other miss stays qualified and only ranks lower.
 */
export function mpcPreferenceDisqualifyReasons(
  profile: MpcCandidateProfile | null,
  check: MpcMatchCheck,
  job: Pick<MpcMatchJob, "stage" | "company_size">
): string[] {
  if (!profile) return [];
  const { wants } = profile;
  const reasons: string[] = [];
  if (check.preferences.industry === "bad" && mpcWantDisqualifies(profile, "industry")) {
    reasons.push("Outside the industries they want");
  } else if (check.industry_unconfirmed) {
    reasons.push(MPC_INDUSTRY_UNCONFIRMED);
  }
  // Size only disqualifies on a clear miss (companySize.ts); a near miss stays, ranked lower.
  if (
    check.preferences.size === "bad" &&
    mpcWantDisqualifies(profile, "company_size") &&
    mpcCompanySizeMissIsClear(wants.company_sizes.value || [], job.company_size)
  ) {
    reasons.push("Not the company size they want");
  }
  if (check.preferences.stage === "bad" && mpcWantDisqualifies(profile, "stage")) {
    const stage = job.stage ? MPC_STAGE_LABELS[job.stage] : "";
    reasons.push(stage ? `Prefers other stages than ${stage}` : "Prefers other stages");
  }
  if (check.preferences.work_model === "bad" && mpcWantDisqualifies(profile, "work_model")) {
    reasons.push("Not the work model they want");
  }
  return reasons;
}

function roleFit(profile: MpcCandidateProfile, job: MpcMatchJob): MpcPreferenceFit {
  const roles = (profile.wants.roles.value || []).filter(Boolean);
  if (profile.wants.roles.state === "unknown" || !roles.length) return "unknown";
  return roleTitleCoverage(job.title, roles).coverage >= 0.5 ? "good" : "bad";
}

function levelFit(profile: MpcCandidateProfile, job: MpcMatchJob): MpcPreferenceFit {
  const level = profile.level.state === "unknown" ? null : profile.level.value;
  const jobLevel = mpcJobLevel(job.title, job.experience_level);
  if (!level || !jobLevel) return "unknown";
  const gap = LEVEL_RANK[jobLevel] - LEVEL_RANK[level];
  if (gap >= 0) return "good";
  if (profile.move.step_down_reason.state !== "unknown" && profile.move.step_down_reason.value) return "unknown";
  return "bad";
}

function payFit(profile: MpcCandidateProfile, job: MpcMatchJob): MpcPreferenceFit {
  if (profile.logistics.salary_floor.state === "unknown") return "unknown";
  const fit = mpcPayFit(profile, job);
  if (fit === "unknown") return "unknown";
  if (fit === "above" || fit === "spans") return "good";
  return "bad";
}

export function mpcCriterionFits(
  profile: MpcCandidateProfile | null,
  job: MpcMatchJob,
  check: MpcMatchCheck
): Record<MpcMatchCriterion, MpcPreferenceFit> {
  if (!profile) {
    return {
      role: "unknown",
      level: "unknown",
      industry: "unknown",
      company_size: "unknown",
      stage: "unknown",
      work_model: "unknown",
      compensation: "unknown",
    };
  }
  return {
    role: roleFit(profile, job),
    level: levelFit(profile, job),
    industry: check.preferences.industry,
    company_size: check.preferences.size,
    stage: check.preferences.stage,
    work_model: check.preferences.work_model,
    compensation: payFit(profile, job),
  };
}

/** One number per criterion in recruiter order; higher is better (good > unknown > bad). */
export function mpcMatchPriorityKey(
  order: unknown,
  fits: Record<MpcMatchCriterion, MpcPreferenceFit>
): number[] {
  return normalizeMpcMatchPriority(order).map((id) => FIT_RANK[fits[id]]);
}

export function compareMpcPriorityKey(a: number[] | undefined, b: number[] | undefined): number {
  const left = a || [];
  const right = b || [];
  const n = Math.max(left.length, right.length);
  for (let i = 0; i < n; i += 1) {
    const delta = (right[i] ?? 0) - (left[i] ?? 0);
    if (delta) return delta;
  }
  return 0;
}

/**
 * Ranking for qualified rows: score band first (Strong > Possible > Long shot), then the
 * recruiter's criterion order within a band, then the score itself. The order reshuffles
 * within a band; it can't lift a Long shot over a Strong match.
 */
export function compareMpcRanked(
  a: { fit: number; priority_key?: number[] },
  b: { fit: number; priority_key?: number[] }
): number {
  return (
    mpcFitBand(b.fit) - mpcFitBand(a.fit) ||
    compareMpcPriorityKey(a.priority_key, b.priority_key) ||
    b.fit - a.fit
  );
}

export function mpcMatchIsDisqualified(reasons: string[] | undefined): boolean {
  return Boolean(reasons?.length);
}
