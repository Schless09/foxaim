/**
 * MpcBrain shared types (client-safe). See notes/mpc-brain.md.
 *
 * Candidate status, kept as MPC stored it so the copied candidates read the same:
 *   active        looking (shown as "Looking")
 *   off_market    took a job elsewhere
 *   placed        placed by us
 *   withdrawn     stopped looking
 *   archived      removed from the list
 */
export type MpcCandidateStatus = "active" | "off_market" | "placed" | "withdrawn" | "archived";
export const MPC_CANDIDATE_STATUSES: readonly MpcCandidateStatus[] = ["active", "off_market", "placed", "withdrawn", "archived"];

/** What a stored context item is. */
export type MpcContextKind = "resume" | "transcript" | "call_note" | "atlas_note" | "recruiter_note";
export const MPC_CONTEXT_KINDS: readonly MpcContextKind[] = ["resume", "transcript", "call_note", "atlas_note", "recruiter_note"];
