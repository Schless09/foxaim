import type { MpcCandidateStatus } from "@/lib/mpc/types";

/** Unconfirmed this long, a candidate needs a check-in before anyone pitches them. */
export const MPC_STALE_AFTER_DAYS = 14;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Statuses the recruiter can pick, in menu order. */
export const MPC_CANDIDATE_STATUSES: MpcCandidateStatus[] = ["active", "off_market", "placed", "withdrawn"];

export const MPC_CANDIDATE_STATUS_LABELS: Record<MpcCandidateStatus, string> = {
  active: "Looking",
  off_market: "Took a job elsewhere",
  placed: "Placed by us",
  withdrawn: "Stopped looking",
  archived: "Archived",
};

export function isMpcCandidateStatus(value: unknown): value is MpcCandidateStatus {
  return typeof value === "string" && value in MPC_CANDIDATE_STATUS_LABELS;
}

/** Only candidates who are looking get matched, judged or refreshed. */
export function mpcCandidateIsLooking(status: string): boolean {
  return status === "active";
}

export type MpcFreshness = {
  confirmed_at: string;
  /** Whole days since the last confirmation. */
  days: number;
  /** Looking, but not confirmed in 14+ days. */
  stale: boolean;
  label: string;
};

export function mpcFreshness(
  candidate: { status: string; last_confirmed_at?: string | null; created_at: string },
  now: Date = new Date()
): MpcFreshness {
  const confirmedAt = candidate.last_confirmed_at || candidate.created_at;
  const ms = Date.parse(confirmedAt);
  const days = Number.isFinite(ms) ? Math.max(0, Math.floor((now.getTime() - ms) / DAY_MS)) : 0;
  const stale = mpcCandidateIsLooking(candidate.status) && days >= MPC_STALE_AFTER_DAYS;
  const label = stale
    ? `Not confirmed in ${days} days`
    : days === 0
      ? "Confirmed today"
      : days === 1
        ? "Confirmed yesterday"
        : `Confirmed ${days} days ago`;
  return { confirmed_at: confirmedAt, days, stale, label };
}

/**
 * Ranking weight when candidates compete for one opportunity: full until the check-in is due,
 * then fades to 0.7 at 60 days so a fresh candidate wins a close call.
 */
export function mpcFreshnessWeight(days: number): number {
  if (days <= MPC_STALE_AFTER_DAYS) return 1;
  const fade = Math.min(1, (days - MPC_STALE_AFTER_DAYS) / (60 - MPC_STALE_AFTER_DAYS));
  return Math.round((1 - 0.3 * fade) * 1000) / 1000;
}
