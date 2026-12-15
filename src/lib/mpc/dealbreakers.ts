/**
 * Dealbreaker guard for MpcBrain profiles. The model can miss a pay figure, a remote-only line,
 * a visa need or a hard "won't" in a long call. Matching on a missed dealbreaker wastes a pitch
 * (or embarrasses the desk), so this pass reads the transcript with plain rules and, where the
 * profile has nothing for that field, asks the recruiter to confirm. It never writes a fact.
 */
import type { MpcCandidateProfile } from "@/lib/mpc/candidateProfile";

export type MpcDealbreakerField = "salary_floor" | "work_model" | "needs_sponsorship" | "no_gos";

export type MpcDealbreakerFlag = {
  field: MpcDealbreakerField;
  /** The transcript line that triggered it (trimmed). */
  quote: string;
  message: string;
};

const PAY = [
  /\$\s?\d{2,3}(?:,\d{3}|\s?k\b)/i,
  /\b\d{2,3}\s?(?:k|thousand)\b(?=[^.?!\n]{0,60}\b(?:base|salary|comp|compensation|pay|total|ote|minimum|floor|at least)\b)/i,
  /\b(?:base|salary|comp|compensation|pay|minimum|floor|at least)\b[^.?!\n]{0,60}\b\d{2,3}\s?(?:k|thousand|,000)\b/i,
];
const WORK_MODEL = /\b(?:remote|hybrid|in[- ]office|on[- ]?site|in the office|commut(?:e|ing)|days a week in)\b/i;
const VISA = /\b(?:visa|h-?1b|sponsor(?:ship)?|green card|work permit|right to work|opt\b|stem opt|tn status|o-?1)\b/i;
const WONT =
  /\b(?:won'?t|will not|wouldn'?t|would never|never want|not interested in|no interest in|don'?t want|do not want|refuse|deal ?breaker|non-?negotiable|hard no|absolutely not)\b/i;

/** Lines of the transcript, split on sentences and speaker turns. */
function sentences(transcript: string): string[] {
  return transcript
    .split(/(?<=[.?!])\s+|\n+/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s.length >= 8);
}

function firstHit(lines: string[], test: (line: string) => boolean): string | null {
  const line = lines.find(test);
  return line ? clipQuote(line) : null;
}

function clipQuote(line: string): string {
  return line.length <= 180 ? line : `${line.slice(0, 177)}…`;
}

function isMissing(fact: { state: string; value: unknown }): boolean {
  if (fact.state === "unknown" || fact.value == null) return true;
  return Array.isArray(fact.value) && fact.value.length === 0;
}

export function dealbreakerFlags(profile: MpcCandidateProfile, transcript: string): MpcDealbreakerFlag[] {
  if (!transcript.trim()) return [];
  const lines = sentences(transcript);
  const flags: MpcDealbreakerFlag[] = [];

  if (isMissing(profile.logistics.salary_floor)) {
    const quote = firstHit(lines, (l) => PAY.some((re) => re.test(l)));
    if (quote) flags.push({ field: "salary_floor", quote, message: "The call mentions pay but the profile has no salary floor. Confirm it." });
  }
  if (isMissing(profile.wants.work_model)) {
    const quote = firstHit(lines, (l) => WORK_MODEL.test(l));
    if (quote) flags.push({ field: "work_model", quote, message: "The call talks about where they work but the profile has no work model. Confirm remote, hybrid or onsite." });
  }
  if (isMissing(profile.logistics.needs_sponsorship)) {
    const quote = firstHit(lines, (l) => VISA.test(l));
    if (quote) flags.push({ field: "needs_sponsorship", quote, message: "The call mentions a visa or sponsorship but the profile doesn't say if they need it. Confirm." });
  }
  const known = profile.no_gos.map((n) => `${n.text} ${n.evidence}`.toLowerCase());
  for (const line of lines) {
    if (!WONT.test(line)) continue;
    const lower = line.toLowerCase();
    // Already captured: a no-go whose evidence overlaps this line.
    if (known.some((k) => overlap(k, lower))) continue;
    flags.push({ field: "no_gos", quote: clipQuote(line), message: "This sounds like a hard no that isn't in the profile. Add it as a no-go or dismiss." });
    if (flags.filter((f) => f.field === "no_gos").length >= 3) break;
  }
  return flags;
}

/** True when a no-go and a line share a run of 3 meaningful words. */
function overlap(a: string, b: string): boolean {
  const words = (s: string) => s.match(/[a-z0-9']{3,}/g) ?? [];
  const wb = words(b);
  const wa = words(a);
  for (let i = 0; i + 2 < wa.length; i++) {
    const tri = wa.slice(i, i + 3).join(" ");
    if (wb.join(" ").includes(tri)) return true;
  }
  return false;
}
