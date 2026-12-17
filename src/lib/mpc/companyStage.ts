import { parseHeadcountRange } from "@/lib/mpc/shared/company-sizes";
import type { MpcFactState, MpcStage } from "@/lib/mpc/candidateProfile";

/**
 * Company stage from free sources only: the funding feed, then company data we already
 * hold. Anything ambiguous stays unknown, which matching treats as neutral.
 */

/** `recruiter`: someone marked the company a staffing firm from a candidate's board. */
export type MpcCompanyStageSource = "funding_feed" | "company_profile" | "company_size" | "recruiter" | "";

export type MpcCompanyStage = {
  stage: MpcStage | null;
  state: MpcFactState;
  source: MpcCompanyStageSource;
  evidence: string;
  /** Date the evidence is from (round announced), when known. */
  as_of: string;
};

export type MpcFundingRoundInput = { round_type: string | null; announced_at: string | null };

export type MpcCompanyFactsInput = {
  funding_stage?: string | null;
  ipo_status?: string | null;
  company_type?: string | null;
  company_size?: string | null;
  is_agency?: boolean | null;
};

export const MPC_UNKNOWN_COMPANY_STAGE: MpcCompanyStage = {
  stage: null,
  state: "unknown",
  source: "",
  evidence: "",
  as_of: "",
};

/** A round this old says little about the company today. IPOs don't expire. */
const ROUND_MAX_AGE_DAYS = 5 * 365;
const MS_PER_DAY = 86_400_000;

function clean(value: unknown): string {
  return String(value ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
}

export function mpcStageFromRoundType(raw: string | null | undefined): MpcStage | null {
  const t = clean(raw);
  if (!t) return null;
  if (/^pre_?seed$/.test(t)) return "pre_seed";
  if (t === "seed" || t === "angel") return "seed";
  if (t === "series_a") return "series_a";
  if (t === "series_b") return "series_b";
  if (/^series_[c-j]$/.test(t)) return "series_c_plus";
  if (t === "growth" || t === "late_stage" || t === "growth_stage" || t === "private_equity") {
    return "late_private";
  }
  if (t === "ipo" || t.startsWith("post_ipo")) return "public";
  return null;
}

/** Normalizes the warehouse's mixed labels ("Series A", "series_a", "Public Company"). */
export function mpcStageFromFundingStageLabel(raw: string | null | undefined): MpcStage | null {
  const t = clean(raw);
  if (!t) return null;
  if (t === "public_company" || t === "public") return "public";
  const series = t.match(/^series_([a-j])$/);
  if (series) return mpcStageFromRoundType(`series_${series[1]}`);
  return mpcStageFromRoundType(t);
}

function companySizeFloor(raw: string | null | undefined): number | null {
  const match = String(raw ?? "").replace(/,/g, "").match(/(\d+)/);
  return match ? Number(match[1]) : null;
}

export function mpcStageFromFundingRound(
  round: MpcFundingRoundInput | null,
  now: Date = new Date()
): MpcCompanyStage {
  if (!round) return MPC_UNKNOWN_COMPANY_STAGE;
  const stage = mpcStageFromRoundType(round.round_type);
  if (!stage) return MPC_UNKNOWN_COMPANY_STAGE;
  const announced = round.announced_at ? Date.parse(round.announced_at) : NaN;
  if (!Number.isFinite(announced)) return MPC_UNKNOWN_COMPANY_STAGE;
  if (stage !== "public" && now.getTime() - announced > ROUND_MAX_AGE_DAYS * MS_PER_DAY) {
    return MPC_UNKNOWN_COMPANY_STAGE;
  }
  const asOf = new Date(announced).toISOString().slice(0, 10);
  return {
    stage,
    state: "known",
    source: "funding_feed",
    evidence: `${String(round.round_type).replace(/_/g, " ")} announced ${asOf}`,
    as_of: asOf,
  };
}

export function mpcStageFromCompanyFacts(facts: MpcCompanyFactsInput | null): MpcCompanyStage {
  if (!facts) return MPC_UNKNOWN_COMPANY_STAGE;
  const known = (stage: MpcStage, evidence: string): MpcCompanyStage => ({
    stage,
    state: "known",
    source: "company_profile",
    evidence,
    as_of: "",
  });
  if (facts.is_agency === true) return known("agency", "Listed as a staffing / recruitment agency");
  // Wilbur's ipo_status: ipo | public | private | self_owned | partnership | government |
  // nonprofit | educational, often blank.
  const ipo = clean(facts.ipo_status);
  if (ipo === "public" || ipo === "ipo") return known("public", "Listed as a public company");
  if (ipo === "government") return known("public_sector", "Listed as a government organization");
  if (ipo === "nonprofit") return known("nonprofit", "Listed as a nonprofit");
  const type = clean(facts.company_type);
  if (/non_?profit|charity/.test(type)) return known("nonprofit", `Company type: ${facts.company_type}`);
  if (/government|public_sector/.test(type)) return known("public_sector", `Company type: ${facts.company_type}`);
  if (type === "public_company") return known("public", `Company type: ${facts.company_type}`);
  const fromLabel = mpcStageFromFundingStageLabel(facts.funding_stage);
  if (fromLabel) return known(fromLabel, `Funding stage: ${facts.funding_stage}`);
  // Size only says "large private" when the record says unlisted; a blank listing is often a
  // public company (Toast, Siemens).
  const unlisted = ipo === "private" || ipo === "self_owned" || ipo === "partnership";
  const size = companySizeFloor(facts.company_size);
  if (unlisted && size !== null && size >= 1001) {
    return {
      stage: "large_private",
      state: "inferred",
      source: "company_size",
      evidence: `${facts.company_size} employees, no funding on record`,
      as_of: "",
    };
  }
  return MPC_UNKNOWN_COMPANY_STAGE;
}

/**
 * Ladder: a dated round beats a stored label, which beats a size guess. A public listing or
 * agency flag on the company always wins, since a later private round can't undo it.
 */
export function resolveMpcCompanyStage(args: {
  latestRound: MpcFundingRoundInput | null;
  company: MpcCompanyFactsInput | null;
  now?: Date;
}): MpcCompanyStage {
  const fromCompany = mpcStageFromCompanyFacts(args.company);
  if (fromCompany.stage === "public" || fromCompany.stage === "agency") return fromCompany;
  const fromRound = mpcStageFromFundingRound(args.latestRound, args.now);
  if (fromRound.stage) return fromRound;
  return fromCompany;
}

/** Stages no 1,000+ person company is at. */
const EARLY_STAGES = new Set<MpcStage>(["pre_seed", "seed", "series_a"]);
const EARLY_STAGE_MAX_HEADCOUNT = 1000;

/**
 * A stage that contradicts the company's size is a data error, not a fact: the warehouse lists
 * Crypto.com (1,001-5,000 people) as "Seed". Treated as unknown so it neither qualifies nor
 * disqualifies a job on stage.
 */
export function mpcPlausibleCompanyStage(stage: MpcCompanyStage, companySize: string | null | undefined): MpcCompanyStage {
  if (!stage.stage || !EARLY_STAGES.has(stage.stage)) return stage;
  const range = parseHeadcountRange(companySize || "");
  return range && range.min >= EARLY_STAGE_MAX_HEADCOUNT ? MPC_UNKNOWN_COMPANY_STAGE : stage;
}
