import { normalizeJobWorkModel } from "@/lib/mpc/sharedSearchPlan";

/** A remote listing: workplace says remote, or the location label leads with "Remote". */
export function mpcJobIsRemote(job: { work_model?: string | null; location_label?: string | null }): boolean {
  if (normalizeJobWorkModel(String(job.work_model || "")) === "remote") return true;
  return /^\s*remote\b/i.test(String(job.location_label || ""));
}

/** Same check for a match already on the candidate page (older campaign searches included). */
export function mpcMatchIsRemote(match: { job_location?: string | null }): boolean {
  return /^\s*remote\b/i.test(String(match.job_location || ""));
}
