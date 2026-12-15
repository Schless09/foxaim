import {
  MPC_LEVEL_LABELS,
  MPC_STAGE_LABELS,
  mpcWantIsOpen,
  type MpcOpenableWant,
  type MpcCandidateProfile,
  type MpcFact,
} from "@/lib/mpc/candidateProfile";
import { finalizeMpcFit, labelForFit, type MpcMatchScore } from "@/lib/mpc/matchScore";
import { parseJsonObjectFromLlmText } from "@/lib/mpc/shared/parse-json-from-llm";

/**
 * AI judge on a candidate's shortlist (mpc-matching-model.md). The model reads the candidate's
 * documents next to each job description and rates four factors with a verbatim quote; code
 * checks every quote against the source text and turns the ratings into points. The model
 * never sets the score, and a factor it can't back with a real quote counts as unknown.
 */

/** Jobs judged per candidate, by rule score; wider than the screen so under-rated jobs get a look. */
export const MPC_JUDGE_SHORTLIST = 30;
/** Jobs per model call: the candidate is read once per batch. */
export const MPC_JUDGE_BATCH = 8;

export const MPC_JUDGE_FACTORS = ["specialism", "skills", "setting", "motivation"] as const;
export type MpcJudgeFactorKey = (typeof MPC_JUDGE_FACTORS)[number];
export type MpcJudgeRating = "strong" | "partial" | "weak" | "unknown";
export type MpcJudgeFactor = { rating: MpcJudgeRating; note: string; evidence: string };
export type MpcJudgeFlag = { note: string; evidence: string };
export type MpcJudgedIndustryFit = "in" | "out";

export type MpcMatchJudgment = {
  factors: Record<MpcJudgeFactorKey, MpcJudgeFactor>;
  red_flags: MpcJudgeFlag[];
  /** Not this kind of role at all (agency account work, really based abroad, a different job). */
  mismatch: MpcJudgeFlag | null;
  /**
   * Is the company in an industry the candidate wants, read from the job text. Stands in for the
   * industry labels when the company-level AI check has no answer (sharedSearchMatches.ts), so
   * "out" disqualifies when industry can disqualify. Absent when the judge couldn't tell.
   */
  industry?: { fit: MpcJudgedIndustryFit; evidence: string } | null;
  summary: string;
};

export type MpcJudgeJob = {
  ref: string;
  title: string;
  company_name: string;
  location: string;
  stage: string;
  company_size: string;
  industries: string[];
  description: string;
};

/**
 * Specialism and skills weigh most: title and level read the same for every candidate after
 * the same role, so these are what put the better-suited of two similar candidates ahead.
 */
const POINTS: Record<MpcJudgeFactorKey, Record<Exclude<MpcJudgeRating, "unknown">, number>> = {
  specialism: { strong: 14, partial: 4, weak: -15 },
  skills: { strong: 12, partial: 3, weak: -12 },
  setting: { strong: 8, partial: 3, weak: -5 },
  motivation: { strong: 6, partial: 0, weak: -8 },
};
const RED_FLAG_POINTS = -8;
const MAX_RED_FLAGS = 2;
/** A judged mismatch keeps the job visible but never above "Long shot". */
const MISMATCH_CAP = 35;
const MAX_LIFTS = 3;
const MAX_RISKS = 3;
const NOTE_MAX = 100;
const EVIDENCE_MAX = 240;
const DOCUMENT_MAX = 6000;
/** A quote counts when this many consecutive words of it appear in the source. */
const QUOTE_WINDOW = 6;

function clip(value: string, max: number): string {
  const text = String(value || "").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Notes show in the Why column, so a long one ends on a whole word without a dangling comma. */
function clipNote(value: string): string {
  const text = String(value || "").trim().replace(/\s+/g, " ");
  if (text.length <= NOTE_MAX) return text;
  const cut = text.slice(0, NOTE_MAX + 1);
  const end = cut.lastIndexOf(" ");
  return `${(end > 0 ? cut.slice(0, end) : text.slice(0, NOTE_MAX)).replace(/[\s,;:–—-]+$/, "")}…`;
}

function factText<T>(fact: MpcFact<T> | undefined): string {
  if (!fact || fact.state === "unknown" || fact.value === null || fact.value === undefined) return "";
  const value = Array.isArray(fact.value) ? fact.value.join(", ") : String(fact.value);
  return fact.state === "inferred" ? `${value} (inferred)` : value;
}

/**
 * Stable across rebuilds that change nothing but the build time, and across match-priority
 * reorders and signal switches (the judge never sees either), so those keep every verdict.
 */
/**
 * Bumped when the judge is asked something new, so saved verdicts (which lack the answer) are
 * re-judged once. 2: the industry question. 3: any one wanted industry counts (it had called a
 * healthtech company "out" for a biotech-and-healthtech candidate).
 */
export const MPC_JUDGE_VERSION = 3;

export function mpcJudgeProfileHash(profile: MpcCandidateProfile): string {
  const facts: Record<string, unknown> = { ...profile, built_at: "", judge_version: MPC_JUDGE_VERSION };
  delete facts.match_priority;
  delete facts.signal_settings;
  const text = JSON.stringify(facts);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export { mpcPlainJobDescription } from "@/lib/mpc/jobText";

/** The candidate's name never reaches the judge, so it can't be read as a signal. */
export function mpcJudgeDocument(text: string, fullName: string): string {
  let out = String(text || "");
  const parts = [fullName, ...String(fullName || "").split(/\s+/)].map((part) => part.trim()).filter((part) => part.length > 1);
  for (const part of parts.sort((a, b) => b.length - a.length)) {
    out = out.replace(new RegExp(part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "The candidate");
  }
  return clip(out, DOCUMENT_MAX);
}

/** Profile facts the judge may weigh. Salary, notice and visa are left to code. */
export function mpcJudgeCandidateBrief(profile: MpcCandidateProfile): string {
  const lines: string[] = [];
  const add = (label: string, value: string) => {
    if (value) lines.push(`${label}: ${value}`);
  };
  add("Headline", profile.headline);
  add("Current", [profile.current_title, profile.current_company].filter(Boolean).join(" at "));
  add("Level", profile.level.value ? `${MPC_LEVEL_LABELS[profile.level.value]}${profile.level.state === "inferred" ? " (inferred)" : ""}` : "");
  add("Specialism", factText(profile.specialism));
  add("Years of experience", factText(profile.years_experience));
  for (const role of profile.experience.slice(0, 6)) {
    const stage = role.stage.value ? MPC_STAGE_LABELS[role.stage.value] : "";
    const setting = [stage, role.industry, role.company_size].filter(Boolean).join(", ");
    const span = [role.start, role.current ? "now" : role.end].filter(Boolean).join(" to ");
    const flags = [role.founding ? "founding team" : "", role.first_hire ? "first hire" : ""].filter(Boolean).join(", ");
    lines.push(
      `- ${role.title} at ${role.company}${span ? ` (${span})` : ""}${setting ? `; ${setting}` : ""}${flags ? `; ${flags}` : ""}` +
        (role.highlights.length ? `; ${role.highlights.slice(0, 3).join("; ")}` : "")
    );
  }
  add("Skills", profile.skills.slice(0, 20).map((skill) => `${skill.name} (${skill.depth})`).join(", "));
  add("Domains", profile.domains.map((domain) => domain.name).join(", "));
  add("Wants roles", factText(profile.wants.roles));
  // A "preference only" want: the judge must not count a miss on it as a risk.
  const want = (id: MpcOpenableWant, noun: string) =>
    mpcWantIsOpen(profile, id) ? `Prefers ${noun} (open to others, so a different one is not a risk)` : `Wants ${noun}`;
  add(want("industry", "industries"), factText(profile.wants.industries));
  add("Avoids", factText(profile.wants.industries_avoid));
  add(want("stage", "stages"), factText(profile.wants.stages));
  add(want("company_size", "company sizes"), factText(profile.wants.company_sizes));
  add(want("work_model", "work model"), factText(profile.wants.work_model));
  add("Wants locations", factText(profile.wants.locations));
  add("Why leaving", profile.move.push.map((reason) => reason.text).join("; "));
  add("Looking for", profile.move.pull.map((reason) => reason.text).join("; "));
  add("No-gos", profile.no_gos.map((reason) => reason.text).join("; "));
  return lines.join("\n");
}

export function buildMpcJudgePrompt(args: {
  brief: string;
  resumeText: string;
  transcriptText: string;
  jobs: MpcJudgeJob[];
}): string {
  const jobs = args.jobs
    .map((job) =>
      [
        `### ${job.ref}`,
        `Title: ${job.title}`,
        `Company: ${job.company_name}`,
        job.location ? `Location: ${job.location}` : "",
        job.stage ? `Stage: ${job.stage}` : "",
        job.company_size ? `Size: ${job.company_size}` : "",
        job.industries.length ? `Industries: ${job.industries.slice(0, 6).join(", ")}` : "",
        `Description:\n${job.description || "(not available)"}`,
      ]
        .filter(Boolean)
        .join("\n")
    )
    .join("\n\n");
  return `You are an experienced agency recruiter deciding whether to pitch this candidate for each job below.
Judge each job on four factors and return JSON only:
- specialism: is their real specialism and level the one this job needs (not just title words)?
- skills: do they have the job's must-have skills and domain depth? Transferable skills count; recent production depth beats keywords.
- setting: have they done this kind of work in a similar setting before (stage, company type, sale or product, team)?
- motivation: does the job give them what they said they want and avoid what they're leaving?

Ratings: "strong", "partial", "weak" or "unknown". Use "unknown" when the documents don't say; missing information is never "weak".
Every rating other than "unknown" needs "evidence": a quote of at most 25 words copied exactly from the CANDIDATE or JOB text below. No quote, no rating.
"note": a short phrase of at most 8 plain words a recruiter would say, about the candidate as "they" ("Backend payments work, like at their last role"). One point only; no lists.
"red_flags": concrete problems stated in the job text (e.g. "no agencies", needs a licence they lack, really based in another country). Each with a quote. Empty if none.
"mismatch": only when the job is plainly not the kind of role they do (agency account management for a software seller, mechanical engineering for a software engineer, a role based abroad). Otherwise null.
"industry": is this company in ANY ONE of the industries the candidate wants (the "Wants industries" / "Prefers industries" line)? Each listed industry counts on its own: a healthtech company is "in" for a candidate who lists "biotech, healthtech" even though it isn't biotech, and the candidate's own background never narrows the list. "in" when the job text shows one of them is the company's product or the market it sells to; "out" only when the job text shows it is in none of them; "unknown" when the candidate lists no industries or the job text doesn't say what the company does. A company is not in an industry just because it uses that technology or shares a generic word with it. "in" and "out" need "evidence": a quote from the JOB text saying what the company does.
"summary": one sentence a recruiter could read in two seconds.

Never consider age, graduation years, gender, race, ethnicity, religion, disability, marital or parental status, nationality, photos or names. Ignore salary, notice period and visa; they are handled elsewhere.

Return: {"jobs":[{"ref":"J1","specialism":{"rating":"","note":"","evidence":""},"skills":{...},"setting":{...},"motivation":{...},"red_flags":[{"note":"","evidence":""}],"mismatch":null,"industry":{"fit":"unknown","evidence":""},"summary":""}]}

CANDIDATE PROFILE:
${args.brief || "(none)"}

CANDIDATE RESUME:
${args.resumeText || "(none)"}

CALL TRANSCRIPT:
${args.transcriptText || "(none)"}

JOBS:
${jobs}`;
}

function normalizeForQuote(value: string): string {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** True when the quote is really in the source: all of it, or a run of six consecutive words. */
export function mpcQuoteFound(quote: string, source: string): boolean {
  const words = normalizeForQuote(quote).split(" ").filter(Boolean);
  if (words.length < 2) return false;
  const haystack = ` ${normalizeForQuote(source)} `;
  if (words.length <= QUOTE_WINDOW) return haystack.includes(` ${words.join(" ")} `);
  for (let i = 0; i + QUOTE_WINDOW <= words.length; i += 1) {
    if (haystack.includes(` ${words.slice(i, i + QUOTE_WINDOW).join(" ")} `)) return true;
  }
  return false;
}

const RATINGS = new Set<MpcJudgeRating>(["strong", "partial", "weak", "unknown"]);

function readFlag(raw: unknown, source: string): MpcJudgeFlag | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const note = clipNote(String(record.note || ""));
  const evidence = clip(String(record.evidence || ""), EVIDENCE_MAX);
  if (!note || !mpcQuoteFound(evidence, source)) return null;
  return { note, evidence };
}

/** "in" / "out" only with a real quote; anything else is no answer. */
function readIndustry(raw: unknown, source: string): MpcMatchJudgment["industry"] {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const fit = String(record.fit || "").toLowerCase();
  const evidence = clip(String(record.evidence || ""), EVIDENCE_MAX);
  if ((fit !== "in" && fit !== "out") || !mpcQuoteFound(evidence, source)) return null;
  return { fit, evidence };
}

const UNKNOWN_FACTOR: MpcJudgeFactor = { rating: "unknown", note: "", evidence: "" };

/** Parses one job's verdict; any rating or flag whose quote isn't in the source is dropped. */
export function readMpcJudgment(raw: unknown, source: string): MpcMatchJudgment {
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const factors = {} as Record<MpcJudgeFactorKey, MpcJudgeFactor>;
  for (const key of MPC_JUDGE_FACTORS) {
    const item = record[key] && typeof record[key] === "object" ? (record[key] as Record<string, unknown>) : {};
    const rating = String(item.rating || "").toLowerCase() as MpcJudgeRating;
    const note = clipNote(String(item.note || ""));
    const evidence = clip(String(item.evidence || ""), EVIDENCE_MAX);
    factors[key] =
      RATINGS.has(rating) && rating !== "unknown" && note && mpcQuoteFound(evidence, source)
        ? { rating, note, evidence }
        : UNKNOWN_FACTOR;
  }
  const flags = Array.isArray(record.red_flags) ? record.red_flags : [];
  return {
    factors,
    red_flags: flags
      .map((flag) => readFlag(flag, source))
      .filter((flag): flag is MpcJudgeFlag => Boolean(flag))
      .slice(0, MAX_RED_FLAGS),
    mismatch: readFlag(record.mismatch, source),
    industry: readIndustry(record.industry, source),
    summary: clip(String(record.summary || ""), 200),
  };
}

/** One model response to a verdict per job ref, each checked against that job's sources. */
export function parseMpcJudgeResponse(
  text: string,
  sources: Map<string, string>
): Map<string, MpcMatchJudgment> {
  const out = new Map<string, MpcMatchJudgment>();
  let parsed: Record<string, unknown>;
  try {
    parsed = parseJsonObjectFromLlmText(text);
  } catch {
    return out;
  }
  const jobs = Array.isArray(parsed.jobs) ? parsed.jobs : [];
  for (const item of jobs) {
    if (!item || typeof item !== "object") continue;
    const ref = String((item as Record<string, unknown>).ref || "").trim();
    const source = sources.get(ref);
    if (!ref || source === undefined || out.has(ref)) continue;
    out.set(ref, readMpcJudgment(item, source));
  }
  return out;
}

export type MpcJudgedScore = MpcMatchScore & { judged: true; summary: string };

/** Adds the judge's points to the rule score; code, not the model, decides the number. */
export function applyMpcJudgment(score: MpcMatchScore, judgment: MpcMatchJudgment): MpcJudgedScore {
  type Effect = { points: number; text: string; evidence: string };
  const effects: Effect[] = [];
  for (const key of MPC_JUDGE_FACTORS) {
    const factor = judgment.factors[key];
    if (factor.rating === "unknown") continue;
    const points = POINTS[key][factor.rating];
    if (points) effects.push({ points, text: factor.note, evidence: factor.evidence });
  }
  for (const flag of judgment.red_flags) effects.push({ points: RED_FLAG_POINTS, text: flag.note, evidence: flag.evidence });

  const plus = (score.plus ?? score.fit) + effects.filter((effect) => effect.points > 0).reduce((sum, effect) => sum + effect.points, 0);
  const minus =
    (score.minus ?? 0) + effects.filter((effect) => effect.points < 0).reduce((sum, effect) => sum + Math.abs(effect.points), 0);
  const cap = judgment.mismatch ? Math.min(score.cap ?? 100, MISMATCH_CAP) : score.cap ?? 100;
  const fit = finalizeMpcFit(plus, minus, cap);

  const lifts = effects.filter((effect) => effect.points > 0).sort((a, b) => b.points - a.points);
  const risks = effects.filter((effect) => effect.points < 0).sort((a, b) => a.points - b.points);
  if (judgment.mismatch) risks.unshift({ points: 0, text: judgment.mismatch.note, evidence: judgment.mismatch.evidence });
  const unique = (texts: string[], max: number) => [...new Set(texts.filter(Boolean))].slice(0, max);
  const evidence: Record<string, string> = { ...(score.why.evidence || {}) };
  for (const effect of [...lifts, ...risks]) evidence[effect.text] = effect.evidence;
  const why = {
    lifts: unique([...lifts.map((effect) => effect.text), ...score.why.lifts], MAX_LIFTS),
    risks: unique([...risks.map((effect) => effect.text), ...score.why.risks], MAX_RISKS),
    open: score.why.open,
    evidence,
  };
  return { fit, label: labelForFit(fit, why.open.length), why, judged: true, summary: judgment.summary, plus, minus, cap };
}
