/** Match rows for MpcBrain, from RecruitchaGTMSaaS lib/mpc/dashboardMatches.ts (without the old outreach-row grouping). */
import type { MpcFitLabel, MpcMatchWhy } from "@/lib/mpc/matchScore";

export type MpcDashboardHiringManager = {
  id: string;
  full_name: string;
  title: string;
  linkedin_profile_url: string;
  avatar_url: string;
  email: string;
  phone: string;
  /** Found by the automatic hiring-manager search, so email and phone can be looked up. */
  contact_lookup: boolean;
};

/** One opening for the candidate with the hiring managers found for it (Signals table rows). */
export type MpcPeopleSignalOnRow = {
  kind: "opening" | "new_hiring_manager" | "funding";
  /** "Jane Doe joined as VP Engineering", "Jane left their Senior SWE role for Stripe", "Raised Series B". */
  detail: string;
  at: string;
  url: string;
};

export type MpcDashboardMatch = {
  key: string;
  role_title: string;
  /**
   * A funding row has no role ("Recently funded"), so this is the role the candidate is
   * targeting: who to look for as the hiring manager (hiringManagers.mpcHmLookupTarget).
   */
  hm_role_title?: string;
  job_url: string;
  job_location: string;
  date_posted: string;
  company_name: string;
  company_linkedin_url: string;
  company_logo_url: string;
  /** Funding stage label when known ("Series A"); empty when unknown. */
  company_stage: string;
  /** Company cache key (domain, else warehouse id); empty for rows from older searches. */
  company_key: string;
  /** Stated-preference fit (known-good minus known-bad); 0 when nothing is known. */
  preference_score: number;
  /** Preference misses that belong in Disqualified, not the qualified list. */
  disqualified_reasons?: string[];
  /** Recruiter criterion order, good > unknown > bad; empty means default. */
  priority_key?: number[];
  /** 0-100 candidate fit (matchScore.ts); null for rows from older searches. */
  fit_score: number | null;
  fit_label: MpcFitLabel | "";
  why: MpcMatchWhy;
  /** The AI judge has read this job against the candidate. */
  judged?: boolean;
  hiring_managers: MpcDashboardHiringManager[];
  /** Where this role's hiring managers are saved (`${domain}|${desk}`); "" with no employer domain. */
  hm_key?: string;
  found_at: string;
  /** Someone who just joined; month-precision, not a posting "New" pill. */
  people_move?: { started_at: string; from_company: string; from_title: string };
  /** Paid People Moves / free funding signals at this company (peopleSignals.ts). */
  people_signals?: MpcPeopleSignalOnRow[];
};

export type MpcMatchSourceRow = Record<string, unknown>;

export type MpcMatchingStatus = "active" | "paused" | "none";

const text = (value: unknown) => String(value ?? "").trim();

/** One opening, whichever search found it: job URL, else company + role. */
export function mpcMatchKey(jobUrl: string, companyName: string, roleTitle: string): string {
  return jobUrl
    ? `url:${jobUrl.toLowerCase().replace(/\/$/, "")}`
    : `job:${companyName.toLowerCase()}:${roleTitle.toLowerCase()}`;
}

/**
 * Shared-search matches in their ranked order, carrying over hiring managers an earlier
 * per-candidate search already found for the same opening; leftover earlier rows follow.
 */
export function mergeMpcMatches(
  ranked: MpcDashboardMatch[],
  earlier: MpcDashboardMatch[],
  limit = Infinity
): MpcDashboardMatch[] {
  const earlierByKey = new Map(earlier.map((match) => [match.key, match]));
  const out = ranked.map((match) => {
    const prior = earlierByKey.get(match.key);
    if (!prior) return match;
    earlierByKey.delete(match.key);
    return { ...match, hiring_managers: prior.hiring_managers };
  });
  return [...out, ...earlierByKey.values()].slice(0, limit);
}

/** Active if any backend search is running; paused if all exist but are off. */
export function mpcMatchingStatus(campaignStatuses: string[]): MpcMatchingStatus {
  if (!campaignStatuses.length) return "none";
  return campaignStatuses.some((status) => status === "active") ? "active" : "paused";
}
