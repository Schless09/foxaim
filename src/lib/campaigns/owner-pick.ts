/** Relationship owners: pure helpers and types shared with the browser (unit tested). */

export type OwnerRequestState =
  | { state: "none" }
  | { state: "already_connected"; owner: string }
  | { state: "requested"; owner: string; jobStatus: string; at: string; error: string | null };

export type OwnerStatus = { owners: { id: string; name: string }[]; request: OwnerRequestState };

export type OwnerCandidate = {
  accountId: string;
  /** Connected, not paused, not locked: can send now. */
  usable: boolean;
  /** Owner requests this account already has for the campaign. */
  load: number;
};

/**
 * The usable owner with the fewest requests so far; ties go to the earlier
 * owner in the list, so requests rotate evenly. Falls back to an unusable owner
 * (the request then waits until that account can send) only when none is usable.
 */
export function pickOwner(candidates: OwnerCandidate[]): string | null {
  const pool = candidates.some((c) => c.usable) ? candidates.filter((c) => c.usable) : candidates;
  let best: OwnerCandidate | null = null;
  for (const c of pool) if (!best || c.load < best.load) best = c;
  return best?.accountId ?? null;
}
