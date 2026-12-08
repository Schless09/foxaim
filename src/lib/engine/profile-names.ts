/**
 * Names from the LinkedIn profile, for prospects imported without them (a CSV
 * of profile URLs only). Messages are rendered when the job is created, so a
 * step that says {{first_name}} would skip every such prospect. The scheduler
 * reads the profile through the sender's own account first and saves the names.
 */
import { extractVariables } from "@/lib/personalization";
import type { StepAction } from "@/lib/db/types";

const NAME_VARS = ["first_name", "last_name"] as const;
/** Steps sent through LinkedIn, where reading the profile first is natural. */
const LINKEDIN_ACTIONS: readonly StepAction[] = ["connection_request", "message", "inmail"];

/** Does this step need a name the prospect doesn't have? */
export function needsProfileNames(
  step: { action: StepAction; body: string },
  prospect: { first_name: string | null; last_name: string | null },
): boolean {
  if (!LINKEDIN_ACTIONS.includes(step.action)) return false;
  const used = extractVariables(step.body);
  return NAME_VARS.some((k) => used.includes(k) && !prospect[k]?.trim());
}

/**
 * A name as people write it in a greeting: no emoji or decoration, no
 * credentials after a comma ("Jane, PhD"), no bracketed extras ("Jane (she/her)").
 * Returns null when nothing usable is left.
 */
export function cleanProfileName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let s = raw.normalize("NFKC");
  s = s.replace(/\([^)]*\)|\[[^\]]*\]/g, " "); // (she/her), [Hiring]
  s = s.split(/[,|]/)[0]; // Jane, PhD / Jane | Founder
  s = s.replace(/[^\p{L}\p{M}'’.\- ]/gu, " "); // emoji, symbols, digits
  s = s.replace(/\s+/g, " ").trim().replace(/^[.'’\-]+|[.'’\-]+$/g, "").trim();
  return s.length >= 1 && s.length <= 60 ? s : null;
}

/**
 * For the pre-launch review: is a missing {{first_name}} / {{last_name}} filled
 * from the LinkedIn profile at send time? True when the variable is a name and
 * every written (non-AI) step that uses it is sent through LinkedIn.
 */
export function nameFilledFromProfile(
  variable: string,
  steps: { action: StepAction; body: string; subject?: string | null; ai_mode?: unknown }[],
): boolean {
  if (!(NAME_VARS as readonly string[]).includes(variable)) return false;
  const using = steps.filter((s) => !s.ai_mode && extractVariables(`${s.body} ${s.subject ?? ""}`).includes(variable));
  return using.length > 0 && using.every((s) => LINKEDIN_ACTIONS.includes(s.action));
}
