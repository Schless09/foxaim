/**
 * "Is this message about the role this campaign recruits for?"
 *
 * Campaigns carry no structured role, and outreach about a role often happens
 * outside the campaign (a teammate's own DM, another campaign, Aimfox), so the
 * only reliable signal is the text itself. A message is about the role when it
 * either:
 *  - names the company from the campaign name ("Procense_Full-stack SWE" -> "Procense"), or
 *  - reuses this campaign's own copy (enough 3-word phrases in common with a
 *    step's message, spintax variations and {{variables}} included).
 */
import { sampleVariations } from "@/lib/spintax";

/** Words in campaign names that describe the job or the outreach, not the company. */
const GENERIC = new Set(
  (
    "swe sde sre eng engineer engineers engineering software developer developers dev full stack fullstack frontend front backend back end " +
    "senior junior staff principal lead head founding founder mid level intern role roles job jobs hiring recruiting recruiter outreach " +
    "campaign campaigns sdr sdrs test copy draft new old connections connection 1st first second warm cold followup follow up " +
    "data machine learning product design designer manager management sales marketing ops operations devops platform infra infrastructure " +
    "mobile ios android web cloud security analyst scientist science research remote hybrid onsite contract part time team"
  ).split(" "),
);

const words = (text: string) => text.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").match(/[\p{L}\p{N}]+/gu) ?? [];

/** Distinctive words from the campaign name: usually the client company. */
export function companyTerms(campaignName: string): string[] {
  const name = campaignName.replace(/\s*·\s*1st connections\s*$/i, "");
  const spaced = name.replace(/[_\-/|·:]+/g, " ");
  return [...new Set(words(spaced).filter((w) => w.length >= 3 && !GENERIC.has(w) && !/^\d+$/.test(w)))];
}

const shingles = (text: string, n = 3) => {
  const w = words(text);
  const out = new Set<string>();
  for (let i = 0; i + n <= w.length; i++) out.add(w.slice(i, i + n).join(" "));
  return out;
};

/** Message copy without {{variables}} so personalised sends still line up. */
function templateTexts(body: string): string[] {
  const plain = body.replace(/\{\{[^}]*\}\}/g, " ");
  try {
    return sampleVariations(plain, 12, 1);
  } catch {
    return [plain.replace(/\{SPIN\}|\{ENDSPIN\}|\|/g, " ")];
  }
}

export type RoleSignals = { terms: string[]; templateShingles: Set<string>[] };

export function roleSignals(campaignName: string, stepBodies: (string | null | undefined)[]): RoleSignals {
  const templateShingles: Set<string>[] = [];
  for (const b of stepBodies) {
    if (!b?.trim()) continue;
    const s = new Set<string>();
    for (const t of templateTexts(b)) for (const x of shingles(t)) s.add(x);
    if (s.size >= 3) templateShingles.push(s);
  }
  return { terms: companyTerms(campaignName), templateShingles };
}

export type RoleMatch = { reason: string; excerpt: string };

function excerptAround(text: string, index: number, len: number) {
  const start = Math.max(0, index - 50);
  const end = Math.min(text.length, index + len + 70);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ").trim()}${end < text.length ? "…" : ""}`;
}

/** Returns why the text is about this role, or null. */
export function matchRole(text: string | null | undefined, signals: RoleSignals): RoleMatch | null {
  if (!text?.trim()) return null;
  const folded = text.normalize("NFKD").replace(/[̀-ͯ]/g, "");
  for (const term of signals.terms) {
    const m = new RegExp(`(^|[^\\p{L}\\p{N}])(${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})(?=$|[^\\p{L}\\p{N}])`, "iu").exec(folded);
    if (m) {
      const at = m.index + m[1].length;
      return { reason: `Mentions “${text.slice(at, at + term.length)}”`, excerpt: excerptAround(text, at, term.length) };
    }
  }
  const mine = shingles(text);
  if (mine.size >= 3) {
    for (const t of signals.templateShingles) {
      let shared = 0;
      for (const s of mine) if (t.has(s)) shared++;
      if (shared >= 4 && shared / mine.size >= 0.3) return { reason: "Same message as this campaign", excerpt: excerptAround(text, 0, 0) };
    }
  }
  return null;
}
