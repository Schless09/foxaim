import { industryWantKey, matchedIndustries, type IndustryMatchCompany } from "@/lib/mpc/industryMatch";
import { parseJsonObjectFromLlmText } from "@/lib/mpc/shared/parse-json-from-llm";

/**
 * AI industry check, for job posts (matchJudgeServer.ts) and signal companies
 * (peopleSignalsServer.ts). Warehouse industry labels are coarse and sometimes wrong (an energy
 * hardware maker filed under "Facilities Management", biotechs under "Research & Development"),
 * and the rules in industryMatch.ts only know the industries someone wrote one for.
 *
 * Two model steps, both cheap classification calls (industryFitServer.ts):
 *  1. Expand (signal companies only): for each wanted industry, the words to look for in a
 *     company's labels and description. Wide on purpose: it only picks which of the
 *     warehouse's companies are worth judging.
 *  2. Judge: read each company (name, labels, tags, description) and say which of the industries
 *     it is really in, or that it can't tell. Saved per company and industry, so no company is
 *     judged twice for the same industry.
 * Pure: prompts, parsing and the fallback. With no answer the rules in industryMatch.ts decide.
 */

const COMPANY_ABOUT_MAX = 600;

/**
 * What the company does, for the industry check. Only about a quarter of warehouse companies
 * have the short `summary`; every one has the longer `description`, so that stands in.
 */
export function mpcCompanyAbout(summary: unknown, description: unknown): string {
  const text = String(summary || "").trim() || String(description || "").trim();
  return text.replace(/\s+/g, " ").slice(0, COMPANY_ABOUT_MAX);
}

export type IndustryExpansion = {
  /** Words found in industry label names ("accounting", "legal"). */
  labels: string[];
  /** Phrases found in a company's own description ("contract lifecycle", "law firms"). */
  terms: string[];
};

export type IndustryJudgeCompany = IndustryMatchCompany & { ref: string; name: string };

/** Companies read per model call. */
export const INDUSTRY_JUDGE_BATCH = 25;

const SUMMARY_MAX = 400;
const MIN_TERM = 3;
const MAX_TERM_WORDS = 3;

/** Labels that cover half the warehouse: as a search word they'd make every company a candidate. */
const BROAD_LABEL =
  /^(software( development)?|computer software|information technology|it services( and it consulting)?|technology|internet|financial services|business services|(management )?consulting|professional services|saas|b2b|b2c)$/;

const GENERIC_TERM = /^(software|platform|technology|solutions?|data|teams?|ai|saas|cloud|tools?|services?|business(es)?|compan(y|ies))$/;

/** The term at the start of a word, so "audit" finds "auditors" but "sox" doesn't find "equinox". */
function hasWord(text: string, term: string): boolean {
  let from = 0;
  for (;;) {
    const at = text.indexOf(term, from);
    if (at < 0) return false;
    if (at === 0 || !/[a-z0-9]/.test(text[at - 1]!)) return true;
    from = at + 1;
  }
}

const clean = (value: unknown) => String(value ?? "").replace(/\s+/g, " ").trim();

function wantedList(wanted: string[]): string[] {
  const seen = new Set<string>();
  return wanted.map(clean).filter((want) => want && !seen.has(want.toLowerCase()) && Boolean(seen.add(want.toLowerCase())));
}

/** Stable cache key for a set of wanted industries. */
export function industryWantSetKey(wanted: string[]): string {
  return [...new Set(wantedList(wanted).map(industryWantKey))].sort().join("|");
}

export function buildIndustryExpandPrompt(wanted: string[]): string {
  return `A recruiter's candidate wants to work in these industries. For each, list what to look for in a company database to find companies in it.

"labels": 0-4 words that appear in standard company industry names (LinkedIn-style, e.g. "Accounting", "Legal Services", "Hospitals") AND are specific to this industry. Most companies with that label must be in the industry. Never a broad label such as "Software Development", "Information Technology", "Financial Services" or "Consulting"; give no labels when only broad ones apply (as for most software niches).
"terms": 12-20 distinctive words a company in that industry uses in a one-paragraph description of its product or customers. One or two words each, never a long phrase, because they are matched exactly: for construction tech "general contractor", "jobsite", "subcontractor", "takeoff", "blueprint"; for dev tools "ci/cd", "developers", "sdk", "open-source", "observability". Specific to the industry: never generic words like "software", "platform", "technology", "solutions", "data", "teams" or "AI".

Return JSON only: {"industries":[{"industry":"<exactly as written below>","labels":[],"terms":[]}]}

INDUSTRIES:
${wantedList(wanted).map((want) => `- ${want}`).join("\n")}`;
}

function stringList(raw: unknown, max: number): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const value = clean(item).toLowerCase();
    const short = value.split(" ").length <= MAX_TERM_WORDS;
    if (value.length >= MIN_TERM && short && !GENERIC_TERM.test(value) && !out.includes(value)) out.push(value);
    if (out.length >= max) break;
  }
  return out;
}

/** Expansion per wanted industry (keyed as the candidate wrote it); industries the model skipped are absent. */
export function parseIndustryExpansion(text: string, wanted: string[]): Map<string, IndustryExpansion> {
  const out = new Map<string, IndustryExpansion>();
  let parsed: Record<string, unknown>;
  try {
    parsed = parseJsonObjectFromLlmText(text);
  } catch {
    return out;
  }
  const byLower = new Map(wantedList(wanted).map((want) => [want.toLowerCase(), want]));
  for (const item of Array.isArray(parsed.industries) ? parsed.industries : []) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const want = byLower.get(clean(record.industry).toLowerCase());
    if (!want || out.has(want)) continue;
    const expansion = {
      labels: stringList(record.labels, 6).filter((label) => !BROAD_LABEL.test(label)),
      terms: stringList(record.terms, 20),
    };
    if (expansion.labels.length || expansion.terms.length) out.set(want, expansion);
  }
  return out;
}

/**
 * Worth judging: the keyword table says yes, or the expansion's words show up in the company's
 * labels or description. Never the final answer for a company that has a description.
 */
export function companyMayFitIndustries(
  wanted: string[],
  company: IndustryMatchCompany,
  expansion: Map<string, IndustryExpansion>
): boolean {
  if (matchedIndustries(wanted, company).length) return true;
  const labels = [...company.industries, ...company.categories].map((value) => value.toLowerCase());
  const summary = String(company.summary || "").toLowerCase();
  for (const want of wantedList(wanted)) {
    const words = expansion.get(want);
    if (!words) continue;
    if (words.labels.some((word) => labels.some((label) => label.includes(word)))) return true;
    if (summary && words.terms.some((term) => hasWord(summary, term))) return true;
  }
  return false;
}

/** Companies are numbered in the prompt (models echo "C1" more reliably than a domain). */
const judgeRef = (index: number) => `C${index + 1}`;

export function buildIndustryJudgePrompt(wanted: string[], companies: IndustryJudgeCompany[]): string {
  const rows = companies
    .map((company, index) =>
      [
        `### ${judgeRef(index)}`,
        `Name: ${clean(company.name) || "(unknown)"}`,
        company.industries.length ? `Industry labels: ${company.industries.slice(0, 6).join(", ")}` : "",
        company.categories.length ? `Tags: ${company.categories.slice(0, 8).join(", ")}` : "",
        `Description: ${clean(company.summary).slice(0, SUMMARY_MAX) || "(none)"}`,
      ]
        .filter(Boolean)
        .join("\n")
    )
    .join("\n\n");
  return `You are an experienced agency recruiter. A candidate wants to work in the industries below. For each company, say which of those industries it is genuinely in.

A company is in an industry only when that industry is what its product is or who its customers are. Being a software or SaaS company does not put it in a software-flavoured industry: "Dev tools" means the product is used by software developers to build software, so accounting software, restaurant scheduling software and HR software are NOT dev tools. "Accounting" means accounting firms, or products whose users are accountants and finance teams. Using a technology, having a department, or sharing a generic word is not enough.
Most companies fit none of the industries, and few fit more than one. Judge from the description; the industry labels and tags are coarse and sometimes wrong, and "Software Development" or "saas" alone prove nothing. With no description, use what you reliably know about a well-known company, else the labels. When you can't tell what the company does, say so with "unsure": true instead of guessing.

For each industry you assign, give "why": the few words of the description (or the label) that show it.

Return JSON only: {"companies":[{"ref":"C1","unsure":false,"in":[{"industry":"<exactly as written below>","why":""}]}]}. One entry per company, using the refs below; "in" is [] when it fits none.

INDUSTRIES:
${wantedList(wanted).map((want) => `- ${want}`).join("\n")}

COMPANIES:
${rows}`;
}

/** One company's answer: the industries it is in, or that the model couldn't tell. */
export type IndustryJudgeVerdict = { in: string[]; unsure: boolean };

/**
 * Each company's answer, keyed by the caller's refs (same order as the prompt). A company the
 * model left out is absent (not judged).
 */
export function parseIndustryJudgeResponse(text: string, refs: string[], wanted: string[]): Map<string, IndustryJudgeVerdict> {
  const out = new Map<string, IndustryJudgeVerdict>();
  let parsed: Record<string, unknown>;
  try {
    parsed = parseJsonObjectFromLlmText(text);
  } catch {
    return out;
  }
  const known = new Map(refs.map((ref, index) => [judgeRef(index), ref]));
  const byLower = new Map(wantedList(wanted).map((want) => [want.toLowerCase(), want]));
  for (const item of Array.isArray(parsed.companies) ? parsed.companies : []) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const ref = known.get(clean(record.ref).toUpperCase());
    if (!ref || out.has(ref)) continue;
    const hits: string[] = [];
    for (const raw of Array.isArray(record.in) ? record.in : []) {
      const named = raw && typeof raw === "object" ? (raw as Record<string, unknown>).industry : raw;
      const want = byLower.get(clean(named).toLowerCase());
      if (want && !hits.includes(want)) hits.push(want);
    }
    // Claiming an industry is an answer even when it also says unsure.
    out.set(ref, { in: hits, unsure: !hits.length && record.unsure === true });
  }
  return out;
}

/** What is saved per industry: "unknown" records that it was asked, so it isn't asked again. */
export type IndustryFitAnswer = "in" | "out" | "unknown";

/** Saved answers by company key, then by industryWantKey. */
export type CompanyIndustryAnswers = Map<string, Map<string, IndustryFitAnswer>>;

export function industryAnswers(wanted: string[], verdict: IndustryJudgeVerdict): Map<string, IndustryFitAnswer> {
  const hits = new Set(verdict.in.map(industryWantKey));
  const out = new Map<string, IndustryFitAnswer>();
  for (const want of wantedList(wanted)) {
    const key = industryWantKey(want);
    out.set(key, hits.has(key) ? "in" : verdict.unsure ? "unknown" : "out");
  }
  return out;
}

/** Saved answers the matcher can use: "unknown" is left to the rules. */
export function usableIndustryVerdicts(answers: ReadonlyMap<string, IndustryFitAnswer> | undefined): Map<string, "in" | "out"> {
  const out = new Map<string, "in" | "out">();
  answers?.forEach((answer, key) => {
    if (answer !== "unknown") out.set(key, answer);
  });
  return out;
}

/**
 * The wanted industries one company is in. The AI's answer decides where it gave one: with only
 * labels the rules are the worse guess (an energy maker labelled "Facilities Management"). With
 * no answer (call failed, over the daily cap, "unsure") the rules stand in, so a model outage
 * never empties a candidate's signals.
 */
export function resolveIndustryVerdict(
  wanted: string[],
  company: IndustryMatchCompany,
  answers: ReadonlyMap<string, IndustryFitAnswer> | undefined
): string[] {
  return matchedIndustries(wanted, company, usableIndustryVerdicts(answers));
}
