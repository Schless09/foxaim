import { classifyJobRole } from "@/lib/mpc/shared/role-classify";
import type { RoleFamily } from "@/lib/mpc/shared/role-families";
import type { MpcCandidateProfile } from "@/lib/mpc/candidateProfile";

/** Recruiter shorthand the title rules don't know. */
const TITLE_ABBREVIATIONS: Array<[RegExp, string]> = [
  [/\bTPMs?\b/gi, "Technical Program Manager"],
  [/\bPMs?\b/g, "Product Manager"],
  [/\bAEs?\b/g, "Account Executive"],
  [/\bSDRs?\b/g, "Sales Development Representative"],
  [/\bBDRs?\b/g, "Business Development Representative"],
  [/\bCSMs?\b/g, "Customer Success Manager"],
  [/\bSWEs?\b/gi, "Software Engineer"],
  [/\bEMs?\b/g, "Engineering Manager"],
  [/\bSREs?\b/g, "Site Reliability Engineer"],
];

/** Expands recruiter shorthand ("Sr AE (remote)" → "Sr Account Executive") for the title rules. */
export function expandMpcTitleShorthand(title: string): string {
  const text = String(title || "").replace(/\([^)]*\)/g, " ");
  return TITLE_ABBREVIATIONS.reduce((out, [pattern, full]) => out.replace(pattern, full), text).trim();
}

function familyForTitle(title: string): RoleFamily | null {
  const text = expandMpcTitleShorthand(title);
  if (!text) return null;
  const family = classifyJobRole(text).role_family;
  return family === "unknown" ? null : family;
}

/**
 * Categorise a candidate by the roles they're targeting, in the same role-family taxonomy jobs
 * are classified into. Falls back to their current title / specialism when no target is stated.
 */
export function mpcCandidateRoleFamilies(
  profile: MpcCandidateProfile | null,
  fallbackTitle = ""
): RoleFamily[] {
  const targets = profile?.wants.roles.value || [];
  const fallbacks = [profile?.current_title || "", profile?.specialism.value || "", fallbackTitle];
  const out: RoleFamily[] = [];
  for (const title of targets.length ? targets : fallbacks) {
    const family = familyForTitle(title);
    if (family && !out.includes(family)) out.push(family);
    if (!targets.length && out.length) break;
  }
  return out;
}
