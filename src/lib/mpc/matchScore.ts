import {
  MPC_STAGE_LABELS,
  type MpcCandidateProfile,
  type MpcFact,
  type MpcStage,
} from "@/lib/mpc/candidateProfile";
import {
  LEVEL_RANK,
  mpcJobLevel,
  mpcLevelBandLabel,
  mpcPayFit,
  type MpcMatchCheck,
  type MpcMatchJob,
} from "@/lib/mpc/matchFilter";
import { mpcCandidateRoleFamilies } from "@/lib/mpc/candidateRoleFamilies";
import { companyInIndustries, matchedIndustries } from "@/lib/mpc/industryMatch";
import { mpcCandidateSalesKind, mpcJobSalesKind } from "@/lib/mpc/roleKind";
import { MPC_RIGHT_TO_WORK_LABELS, mpcSponsorFit } from "@/lib/mpc/sponsorship";

/**
 * Untuned v1 fit score from facts checkable without an AI judge (mpc-matching-model.md).
 * Starts neutral; only known (or inferred, at reduced weight) facts move it, so a thin
 * profile stays near the middle. Code combines the factors; nothing here is model output.
 */

export type MpcFitLabel = "Strong match" | "Possible match · needs info" | "Possible match" | "Long shot";

export type MpcMatchWhy = {
  /** Facts that raised the score, largest first. */
  lifts: string[];
  /** Facts that lowered it, largest first. */
  risks: string[];
  /** Unknowns worth confirming before pitching. */
  open: string[];
  /** The quote behind an AI-judged item, keyed by its text. */
  evidence?: Record<string, string>;
};

export type MpcMatchScore = {
  fit: number;
  label: MpcFitLabel;
  why: MpcMatchWhy;
  /** Uncapped lifting total. Judge boosts add here so they cannot hide known misses. */
  plus?: number;
  /** Absolute lowering total, taken off after the 100 ceiling. */
  minus?: number;
  /** Hard cap after plus/minus (step down, preference misses). */
  cap?: number;
};

/** Where a match with nothing known lands. */
export const MPC_NEUTRAL_FIT = 45;
const BASE = MPC_NEUTRAL_FIT;
const INFERRED_WEIGHT = 0.6;
/**
 * A known step down with no stated reason caps the total: great on paper, but they're unlikely
 * to take it. Preference misses come off the top of the score so they still show at 100.
 */
const KNOWN_BAD_CAP = 65;
const STRONG = 75;
const POSSIBLE = 55;
/** Same bar as opportunities.MPC_DISQUALIFY_BELOW_SCORE (kept here to avoid an import cycle). */
const QUALIFY_BAR = 60;
/** Score lines a soft ceiling must never push a match across. */
const SCORE_LINES = [POSSIBLE, QUALIFY_BAR, STRONG];
/** How far below a ceiling the squeeze starts (unless a score line sits closer). */
const SOFT_RANGE = 20;
/** Two known preference misses, or a known industry miss, cannot be a Strong match. */
const PREFERENCE_MISS_CAP = STRONG - 1;
/** Speculative (no JD) cannot be a Strong match. */
export const MPC_SPECULATIVE_FIT_CAP = STRONG - 1;
const MAX_LIFTS = 3;
const MAX_RISKS = 2;
const MAX_OPEN = 2;

const W = {
  title: 25,
  titlePartial: 10,
  titleMiss: -12,
  sameLevel: 12,
  stepUp: 4,
  stepDown: -10,
  sameStage: 10,
  sameIndustry: 10,
  wantStage: 8,
  wantIndustry: 8,
  wantSize: 5,
  wantWork: 5,
  softwareSale: 6,
  otherSale: -10,
  payAbove: 4,
  payNear: -5,
  payBelow: -10,
  /** Only for candidates who need a visa; a stated need drops refusing postings before scoring. */
  sponsorRefuses: -20,
  sponsorOffered: 12,
  sponsorFiler: 10,
  sponsorFewFilings: 5,
  sponsorSameCategory: 3,
  sponsorLapsed: -6,
  sponsorNoRecord: -8,
  relocationHelp: 4,
};

/** Ten or more H-1B filings in two years reads as a regular sponsor. */
const REGULAR_SPONSOR_FILINGS = 10;

type Effect = {
  points: number;
  text: string;
  knownBad?: boolean;
  preference?: boolean;
  industry?: boolean;
  /** Counts toward the score but isn't a reason to show (an assumed title). */
  hidden?: boolean;
};

/** Where a ceiling starts to bend: never below a score line under it (55, 60, 75). */
function softKnee(ceiling: number): number {
  return Math.max(ceiling - SOFT_RANGE, ...SCORE_LINES.filter((line) => line < ceiling));
}

/** Lifts past the 100 ceiling count this much above the knee, to order the best-evidenced. */
const OVERFLOW_WEIGHT = 0.25;

/**
 * Lifts cannot hide misses: misses come off after the 100 ceiling, as before. A score under
 * the knee is exactly what it always was. Above the knee, the ceiling (100, or a cap for a step
 * down, preference misses, speculative or a judged mismatch) bends instead of clipping, so a
 * 85 and a 120 stay apart rather than both reading as the cap. Above the knee the score stays
 * above it and under the ceiling, so no match changes band, label or qualification.
 */
export function finalizeMpcFit(plus: number, minus: number, cap = 100): number {
  const value = Math.min(100, plus) - minus;
  const ceiling = Math.min(cap, 100);
  const knee = softKnee(ceiling);
  if (value < knee) return Math.max(0, Math.round(value));
  const spread = value + Math.max(0, plus - 100) * OVERFLOW_WEIGHT;
  const range = ceiling - knee;
  const bent = knee + range * (1 - Math.exp(-(spread - knee) / (range * 1.5)));
  // The overflow orders matches; it never lifts one past what the hard ceiling gave it.
  return Math.round(Math.min(value, bent));
}

function factWeight<T>(fact: MpcFact<T> | undefined): number {
  if (!fact || fact.state === "unknown" || fact.value === null) return 0;
  return fact.state === "known" ? 1 : INFERRED_WEIGHT;
}

const TITLE_STOPWORDS = new Set([
  "and", "of", "the", "for", "a", "an", "to", "in", "at", "with", "us", "remote", "hybrid", "onsite",
  "start", "senior", "sr", "junior", "jr", "lead", "staff", "principal", "i", "ii", "iii", "iv",
]);

const TITLE_EXPANSIONS: Array<[RegExp, string]> = [
  [/\bae\b/g, "account executive"],
  [/\bsdr\b/g, "sales development representative"],
  [/\bbdr\b/g, "business development representative"],
  [/\bswe\b/g, "software engineer"],
  [/\beng\b/g, "engineer"],
  [/\bmgr\b/g, "manager"],
  [/\bmidmarket\b/g, "mid market"],
];

export function titleTokens(value: string): Set<string> {
  let text = ` ${String(value || "").toLowerCase()} `;
  for (const [pattern, replacement] of TITLE_EXPANSIONS) text = text.replace(pattern, replacement);
  return new Set(
    text
      .split(/[^a-z0-9]+/)
      .map((token) => (token.length > 3 ? token.replace(/s$/, "") : token))
      .filter((token) => token && !TITLE_STOPWORDS.has(token))
  );
}

/** Share of the closest wanted role's words that appear in the job title (0-1). */
export function roleTitleCoverage(jobTitle: string, wantedRoles: string[]): { coverage: number; role: string } {
  const job = titleTokens(jobTitle);
  let best = { coverage: 0, role: "" };
  for (const role of wantedRoles) {
    const wanted = titleTokens(role);
    if (!wanted.size) continue;
    const hit = [...wanted].filter((token) => job.has(token)).length / wanted.size;
    if (hit > best.coverage) best = { coverage: hit, role };
  }
  return best;
}

function titleEffect(profile: MpcCandidateProfile, job: MpcMatchJob): Effect | null {
  const weight = factWeight(profile.wants.roles);
  const roles = (profile.wants.roles.value || []).filter(Boolean);
  if (!weight || !roles.length) return null;
  const { coverage } = roleTitleCoverage(job.title, roles);
  const hidden = Boolean(job.title_assumed);
  if (coverage >= 0.99) return { points: W.title * weight, text: "Title matches a role they want", hidden };
  if (coverage >= 0.5) return { points: W.titlePartial * weight, text: "Close to a role they want", hidden };
  return { points: W.titleMiss * weight, text: "Not a title they asked for", hidden };
}

function levelEffect(profile: MpcCandidateProfile, job: MpcMatchJob): Effect | null {
  const weight = factWeight(profile.level);
  const level = profile.level.value;
  const jobLevel = mpcJobLevel(job.title, job.experience_level);
  if (!weight || !level || !jobLevel) return null;
  const gap = LEVEL_RANK[jobLevel] - LEVEL_RANK[level];
  // An assumed title is their own target role, so its level is theirs too: no reason to show.
  const hidden = Boolean(job.title_assumed);
  if (gap === 0) return { points: W.sameLevel * weight, text: `${mpcLevelBandLabel(level)} level, same as now`, hidden };
  if (gap === 1) return { points: W.stepUp * weight, text: "A step up", hidden };
  if (gap === -1) {
    if (profile.move.step_down_reason.state !== "unknown" && profile.move.step_down_reason.value) {
      return { points: 0, text: "" };
    }
    return { points: W.stepDown * weight, text: "A step down", knownBad: profile.level.state === "known" };
  }
  return null;
}

function stageLabel(stage: MpcStage): string {
  return MPC_STAGE_LABELS[stage] || stage;
}

function settingEffects(profile: MpcCandidateProfile, job: MpcMatchJob): Effect[] {
  const out: Effect[] = [];
  if (job.stage) {
    const before = profile.experience.some(
      (role) => role.stage.state !== "unknown" && role.stage.value === job.stage && role.company.trim()
    );
    if (before) out.push({ points: W.sameStage, text: `Has worked at a ${stageLabel(job.stage)} company` });
  }
  if (job.industries.length) {
    const background = [
      ...profile.experience.map((role) => role.industry),
      ...profile.domains.map((domain) => domain.name),
    ].filter(Boolean);
    // Same matcher as their wanted industries, so a biotech role is never "Electronics background".
    const shared = background.length
      ? job.industries.find((industry) => companyInIndustries(background, { industries: [industry], categories: [] }))
      : null;
    if (shared) out.push({ points: W.sameIndustry, text: `${shared} background` });
  }
  return out;
}

function saleEffect(profile: MpcCandidateProfile, job: MpcMatchJob): Effect | null {
  if (mpcCandidateSalesKind(profile) !== "software") return null;
  const kind = mpcJobSalesKind(job);
  if (kind === "software") return { points: W.softwareSale, text: "Software sale, like before" };
  if (kind === "other_business") return { points: W.otherSale, text: "Not a software company" };
  return null;
}

function payEffect(profile: MpcCandidateProfile, job: MpcMatchJob): Effect | null {
  const weight = factWeight(profile.logistics.salary_floor);
  if (!weight) return null;
  const fit = mpcPayFit(profile, job);
  if (fit === "above") return { points: W.payAbove * weight, text: "Pays above their floor" };
  if (fit === "near") return { points: W.payNear * weight, text: "Pay tops out just under their floor" };
  if (fit === "below") return { points: W.payBelow * weight, text: "Pay tops out under their floor" };
  return null;
}

function sponsorshipEffect(profile: MpcCandidateProfile, job: MpcMatchJob): Effect | null {
  const weight = factWeight(profile.logistics.needs_sponsorship);
  if (!weight || profile.logistics.needs_sponsorship.value !== true) return null;
  const fit = mpcSponsorFit(job.terms, mpcCandidateRoleFamilies(profile));
  switch (fit.kind) {
    case "refuses":
      return { points: W.sponsorRefuses * weight, text: `Posting says ${MPC_RIGHT_TO_WORK_LABELS[fit.flag]}` };
    case "offered":
      return { points: W.sponsorOffered * weight, text: "Posting offers visa sponsorship" };
    case "filer": {
      const regular = fit.recent >= REGULAR_SPONSOR_FILINGS;
      const points = (regular ? W.sponsorFiler : W.sponsorFewFilings) + (fit.category ? W.sponsorSameCategory : 0);
      const filings = `${fit.recent} H-1B filing${fit.recent === 1 ? "" : "s"} in the last two years`;
      return {
        points: points * weight,
        text: fit.category ? `${filings}, some for ${fit.category} roles` : regular ? `Sponsors visas: ${filings}` : `Few H-1B filings: ${filings}`,
      };
    }
    case "lapsed":
      return { points: W.sponsorLapsed * weight, text: `No H-1B filings since ${fit.last_year}` };
    case "none_on_record":
      return { points: W.sponsorNoRecord * weight, text: "No H-1B filings on record" };
    case "unknown":
      return null;
  }
}

function relocationEffect(profile: MpcCandidateProfile, job: MpcMatchJob): Effect | null {
  const weight = factWeight(profile.wants.relocate);
  if (!weight || profile.wants.relocate.value !== true || !job.terms?.perks?.includes("relocation")) return null;
  return { points: W.relocationHelp * weight, text: "Offers relocation help" };
}

/** A visa need with no posting statement and no sponsoring record to go on. */
function sponsorshipUnconfirmed(profile: MpcCandidateProfile, job: MpcMatchJob): boolean {
  if (profile.logistics.needs_sponsorship.state === "unknown" || profile.logistics.needs_sponsorship.value !== true) return false;
  const kind = mpcSponsorFit(job.terms).kind;
  return kind === "unknown" || kind === "lapsed" || kind === "none_on_record";
}

function preferenceEffects(profile: MpcCandidateProfile, job: MpcMatchJob, check: MpcMatchCheck): Effect[] {
  const out: Effect[] = [];
  const add = (
    fit: string,
    weight: number,
    points: number,
    good: string,
    bad: string,
    flags: Pick<Effect, "industry"> = {}
  ) => {
    if (fit === "good") out.push({ points: points * weight, text: good });
    if (fit === "bad") out.push({ points: -points * weight, text: bad, preference: true, ...flags });
  };
  const stage = job.stage ? stageLabel(job.stage) : "";
  add(check.preferences.stage, factWeight(profile.wants.stages), W.wantStage, `Wants ${stage}`, `Prefers other stages than ${stage}`);
  add(
    check.preferences.industry,
    factWeight(profile.wants.industries),
    W.wantIndustry,
    `Wants ${check.industry_matched || matchedIndustries(profile.wants.industries.value || [], { industries: job.industries, categories: [] })[0] || "this industry"}`,
    "Outside the industries they want",
    { industry: true }
  );
  add(check.preferences.size, factWeight(profile.wants.company_sizes), W.wantSize, "Company size they want", "Not the company size they want");
  add(check.preferences.work_model, factWeight(profile.wants.work_model), W.wantWork, "Work model they want", "Not the work model they want");
  return out;
}

export function mpcJobIsSpeculative(job: Pick<MpcMatchJob, "job_url">): boolean {
  return job.job_url === "";
}

function openItems(profile: MpcCandidateProfile, job: MpcMatchJob): string[] {
  const open: string[] = [];
  if (mpcJobIsSpeculative(job)) open.push("No job description yet");
  if (sponsorshipUnconfirmed(profile, job)) open.push("Confirm they sponsor visas");
  if (profile.wants.roles.state === "unknown") open.push("Confirm which roles they want");
  if (profile.level.state === "inferred" && mpcJobLevel(job.title, job.experience_level)) {
    open.push("Confirm seniority — we inferred it");
  }
  if (!job.stage && profile.wants.stages.state !== "unknown") open.push("Company stage unknown");
  return open.slice(0, MAX_OPEN);
}

/** Score band for ranking: 2 = Strong range, 1 = Possible, 0 = Long shot. */
export function mpcFitBand(fit: number): number {
  if (fit >= STRONG) return 2;
  if (fit >= POSSIBLE) return 1;
  return 0;
}

export function labelForFit(fit: number, openCount: number): MpcFitLabel {
  if (fit >= STRONG) return openCount ? "Possible match · needs info" : "Strong match";
  if (fit >= POSSIBLE) return "Possible match";
  return "Long shot";
}

export function scoreMpcMatch(profile: MpcCandidateProfile | null, job: MpcMatchJob, check: MpcMatchCheck): MpcMatchScore {
  if (!profile) return { fit: BASE, label: labelForFit(BASE, 1), why: { lifts: [], risks: [], open: ["Build the profile"] } };
  const effects = [
    titleEffect(profile, job),
    levelEffect(profile, job),
    ...settingEffects(profile, job),
    saleEffect(profile, job),
    payEffect(profile, job),
    sponsorshipEffect(profile, job),
    relocationEffect(profile, job),
    ...preferenceEffects(profile, job, check),
  ].filter((effect): effect is Effect => Boolean(effect && effect.points && effect.text));

  const plus = BASE + effects.filter((effect) => effect.points > 0).reduce((sum, effect) => sum + effect.points, 0);
  const minus = effects.filter((effect) => effect.points < 0).reduce((sum, effect) => sum + Math.abs(effect.points), 0);
  const preferenceMisses = effects.filter((effect) => effect.preference).length;
  let cap = 100;
  if (effects.some((effect) => effect.knownBad)) cap = Math.min(cap, KNOWN_BAD_CAP);
  if (preferenceMisses >= 2 || effects.some((effect) => effect.industry)) cap = Math.min(cap, PREFERENCE_MISS_CAP);
  if (mpcJobIsSpeculative(job)) cap = Math.min(cap, MPC_SPECULATIVE_FIT_CAP);
  const fit = finalizeMpcFit(plus, minus, cap);

  const shown = effects.filter((e) => !e.hidden);
  const lifts = shown.filter((e) => e.points > 0).sort((a, b) => b.points - a.points);
  const risks = shown.filter((e) => e.points < 0).sort((a, b) => a.points - b.points);
  const open = openItems(profile, job);
  return {
    fit,
    label: labelForFit(fit, open.length),
    why: {
      lifts: lifts.slice(0, MAX_LIFTS).map((e) => e.text),
      risks: risks.slice(0, MAX_RISKS).map((e) => e.text),
      open,
    },
    plus,
    minus,
    cap,
  };
}
