import "server-only";
/**
 * MpcBrain profile builder: reads a candidate's resume and screening call and writes the
 * known / inferred / unknown profile (src/lib/mpc/candidateProfile.ts). Runs on Gemini in two
 * parallel parts (background, wants) so neither answer gets cut off, then a deterministic
 * dealbreaker guard checks the call for pay, work model, visa and "won't" statements the model
 * left out, and turns each into a question for the recruiter instead of a guessed fact.
 */
import { ApiError as GeminiApiError, GoogleGenAI } from "@google/genai";
import { env } from "@/lib/env";
import { logger } from "@/lib/logger";
import { MPC_LEVELS, MPC_STAGES, normalizeMpcCandidateProfile, type MpcCandidateProfile } from "@/lib/mpc/candidateProfile";
import { dealbreakerFlags, type MpcDealbreakerFlag } from "@/lib/mpc/dealbreakers";

/** Flash, not Flash Lite: Lite dropped no-gos and salary floors in the MPC tests. */
export const MPC_PROFILE_MODELS = ["gemini-3.5-flash", "gemini-3-flash-preview", "gemini-2.5-flash"];
const MAX_OUTPUT_TOKENS = 16_000;

export type MpcProfilePart = "background" | "wants";

const PROMPT_INTRO = `You are a senior agency recruiter writing up a candidate after reading their resume and your screening call. Another system matches them to roles from your notes, so be exact about what you actually know.

Every fact is an object {"value": ..., "state": "known" | "inferred" | "unknown", "evidence": "...", "source": "resume" | "transcript"}.
- known: stated outright. evidence = a short verbatim quote (max 25 words).
- inferred: a safe conclusion a recruiter would bet on. evidence = the quote it rests on plus the reasoning in a few words.
- unknown: not covered. Use {"value": null, "state": "unknown", "evidence": "", "source": ""}. Unknown is fine and expected — never fill a gap with a guess.

`;

const BACKGROUND_SECTION = `WHAT THEY HAVE DONE (resume first, the call fills gaps)
- experience: most recent first, max 12 roles. For each: title, company, start/end (YYYY-MM or YYYY), current, level, scope, team_size (direct reports, null if not stated), industry (short, e.g. "Health tech", "B2B SaaS", "Fintech"), company_size (one of 1-10, 11-50, 51-200, 201-500, 501-1000, 1001-5000, 5001-10000, 10001+, or "" if unknown), founding (true only if founder, co-founder, founding team member or employee under ~10 is stated; a "Founding X" title at a company past Series A is first_hire, not founding), first_hire (first person in their function or segment), build_phase (zero_to_one | scale | mature | turnaround | ""), highlights (max 3 concrete achievements with numbers when given, each a plain string).
- experience[].stage: company stage AT THE TIME they were there, one of [${MPC_STAGES.join(", ")}]. known if the resume or call says it ("seed-stage", "Series B"). inferred for well-known companies (Google → public) or clear descriptions ("5-person startup" → seed). Otherwise unknown. Never guess from the company name alone.
- level: their REAL level, one of [${MPC_LEVELS.join(", ")}], normalized for company size and scope (a "VP Engineering" managing 2 people at a 6-person startup is closer to lead; a "Software Engineer II" at a big tech company is mid). Base it on scope, team size, years and responsibilities, not the title alone.
- scope: what their CURRENT (or most recent) role is day to day, one of:
  - ic: no direct reports. Mentoring, leading projects, being a tech lead without reports, helping hire, or managing contractors / agencies are still ic.
  - player_coach: has direct reports (stated, e.g. "I manage 3 people", "led a team of 4") AND still does the hands-on work themselves.
  - manager: mostly manages people (runs a team, or has managers reporting to them) rather than doing the work.
  Evidence must be about people reporting to them. A title, a list of skills or functions, or past management alone is not evidence: if they managed before but say they don't now ("I haven't led a team in a while", consulting, solo), use their current role. If the resume and call don't say whether anyone reports to them, use state "unknown". Use the same rules for each experience row's scope.
- specialism: what they actually are, not the generic title (e.g. "Backend engineer (payments infra)", "ML engineer (NLP)", "Full-cycle tech recruiter").
- years_experience: total professional years; inferred from the timeline is fine.
- skills: max 20, each {name, depth: core|working|familiar, last_used (YYYY or ""), evidence}. core = used in production in a recent role; familiar = listed only.
- domains: regulated or specialist domain knowledge (HIPAA, HL7/FHIR, PCI, SOC 2, EHR, underwriting...), each {name, evidence}.
- location / country: where they live now, from the resume or call.

`;

const WANTS_SECTION = `WHAT THEY WANT NEXT (the call is the source of truth; the resume never tells you what they want)
- wants.roles, wants.industries, wants.industries_avoid, wants.locations: string lists.
- wants.industries_open: true/false, are the industries they named a preference rather than a requirement? true (known) when they say they'd consider others ("mainly fintech but I'm open", "those are just examples", "not only those"). false (known) when they say only those ("I only want healthcare"). inferred true when they list industries as interests or examples ("I'm interested in X, Y, things like that") without ruling the rest out. unknown when they named no industries or it isn't clear.
- wants.stages_open, wants.company_sizes_open, wants.work_model_open: true/false, the same question for stage, company size and work model. known true only when they say that one is flexible ("ideally Series A but open", "hybrid preferred, could do office"); known false when they say it is a requirement ("remote only", "nothing bigger than 200 people"). Otherwise unknown: do not infer these.
- wants.stages: list from the stage values above, exactly as written there (Series C, D or later is "series_c_plus"). Map "early-stage startup" → ["pre_seed","seed","series_a"] (inferred), "scale-up" → ["series_b","series_c_plus"] (inferred).
- wants.company_sizes: every size band the range they gave covers, using only the band strings above ("50 to 500 people" → ["51-200","201-500"]); never a range of your own.
- wants.work_model: list of remote | hybrid | onsite.
- wants.relocate: true/false.
- move.push: why they are leaving (each {text, evidence, source}). move.pull: what attracts them. move.step_down_reason: only if they want a smaller title/scope and say why.
- logistics.salary_floor / salary_target: the fact's "value" is an object {"amount": number, "currency": "USD"|"GBP"|"EUR"|..., "period": "year"|"day"|"hour"}, e.g. "value": {"amount": 150000, "currency": "USD", "period": "year"}. Only when a number is said. "150 to 170" → floor 150000, target 170000.
- logistics.notice: e.g. "2 weeks", "1 month", "Immediately".
- logistics.needs_sponsorship: true/false. known only when they say it. inferred true is allowed ONLY when the resume places them in a different country from every place they want to work and they never mention right to work there (source "resume"). NEVER infer visa status from names, nationality, languages or where they studied.
- logistics.other_processes: names of companies they are interviewing with, as plain strings. known [] if they say they are not interviewing anywhere else.
- companies_in_process: companies where something concrete already happened with this candidate, each {company, status, evidence}. status is one of: applied, interviewing, offer, rejected, submitted (their profile was sent), pitched (a recruiter presented the company to them, including on this call), declined (they spoke with the company and turned it down). A company they only mention — as a salary benchmark ("for example, Anthropic pays less"), a former colleague's employer, a competitor, somewhere they admire or might consider — is NOT in process: leave it out. Only use pitched when the recruiter in the transcript names the company as an opportunity for this candidate.
- no_gos: hard "won't" statements (each {text, evidence, source}), e.g. "no crypto", "won't commute more than 45 minutes".

`;

const PRIVACY_RULE = `Never record age, date of birth, graduation year as an age proxy, gender, race, ethnicity, religion, disability, marital or parental status, or photos.

`;

const BACKGROUND_SHAPE = `Also return headline (one sentence, how you'd pitch them in 20 words), current_title, current_company.

Return ONLY JSON:
{
  "headline": "", "current_title": "", "current_company": "",
  "location": FACT, "country": FACT, "specialism": FACT, "level": FACT, "scope": FACT, "years_experience": FACT,
  "experience": [{"title":"","company":"","start":"","end":"","current":false,"level":"","scope":"","team_size":null,"stage":FACT,"industry":"","company_size":"","founding":false,"first_hire":false,"build_phase":"","highlights":[]}],
  "skills": [], "domains": []
}`;

const WANTS_SHAPE = `Return ONLY JSON:
{
  "wants": {"roles": FACT, "industries": FACT, "industries_open": FACT, "industries_avoid": FACT, "stages": FACT, "stages_open": FACT, "company_sizes": FACT, "company_sizes_open": FACT, "work_model": FACT, "work_model_open": FACT, "locations": FACT, "relocate": FACT},
  "move": {"push": [], "pull": [], "step_down_reason": FACT},
  "logistics": {"salary_floor": FACT, "salary_target": FACT, "notice": FACT, "needs_sponsorship": FACT, "other_processes": FACT},
  "no_gos": [], "companies_in_process": []
}`;

export function buildMpcProfilePrompt(part: MpcProfilePart, args: { resumeText: string; transcriptText: string }): string {
  const section = part === "background" ? BACKGROUND_SECTION : WANTS_SECTION;
  const shape = part === "background" ? BACKGROUND_SHAPE : WANTS_SHAPE;
  return `${PROMPT_INTRO}${section}${PRIVACY_RULE}${shape}

CALL TRANSCRIPT:
${clip(args.transcriptText, 20000) || "(none)"}

RESUME:
${clip(args.resumeText, 15000) || "(none)"}`;
}

function clip(text: string, max: number): string {
  const t = String(text || "").trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

export function mergeMpcProfileParts(background: unknown, wants: unknown): Record<string, unknown> {
  const record = (value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const b = record(background);
  const w = record(wants);
  return {
    ...b,
    wants: w.wants,
    move: w.move,
    logistics: w.logistics,
    no_gos: w.no_gos,
    companies_in_process: w.companies_in_process,
  };
}

let gemini: Pick<GoogleGenAI, "models"> | null = null;
/** Test hook. */
export function __setMpcGeminiClient(c: Pick<GoogleGenAI, "models"> | null) {
  gemini = c;
}
/** The shared Gemini client (profile builds and the match judge). */
export function mpcGeminiClient() {
  return (gemini ??= new GoogleGenAI({ apiKey: env().GEMINI_API_KEY, httpOptions: { timeout: 120_000 } }));
}

function profileModels(): string[] {
  return env().FOXAIM_MPC_PROFILE_MODEL?.split(",").map((m) => m.trim()).filter(Boolean) ?? MPC_PROFILE_MODELS;
}

export class MpcProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MpcProfileError";
  }
}

/** One part, one model at a time; a cut-off or unreadable answer is retried once on the same model. */
async function buildPart(part: MpcProfilePart, prompt: string): Promise<{ json: Record<string, unknown>; model: string }> {
  let lastError = "no model answered";
  for (const model of profileModels()) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await mpcGeminiClient().models.generateContent({
          model,
          contents: prompt,
          config: { responseMimeType: "application/json", temperature: 0, maxOutputTokens: MAX_OUTPUT_TOKENS },
        });
        const finish = String(res.candidates?.[0]?.finishReason ?? "");
        const json = parseObject(res.text);
        if (json && finish !== "MAX_TOKENS") return { json, model: res.modelVersion ?? model };
        lastError = finish === "MAX_TOKENS" ? "the answer was cut off" : "the answer was not readable JSON";
        logger.warn("mpc.profile_bad_output", { part, model, finish, attempt });
      } catch (e) {
        const status = e instanceof GeminiApiError ? e.status : 0;
        lastError = (e as Error).message.slice(0, 300);
        logger.warn("mpc.profile_gemini_error", { part, model, status, error: lastError });
        if ([400, 403, 404].includes(status)) break; // this model isn't available: try the next one
        if (attempt === 1) break;
      }
    }
  }
  throw new MpcProfileError(`Could not build the ${part} part of the profile: ${lastError}`);
}

function parseObject(text: string | undefined): Record<string, unknown> | null {
  if (!text) return null;
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "");
  try {
    const v = JSON.parse(trimmed);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export type MpcBuiltProfile = { profile: MpcCandidateProfile; flags: MpcDealbreakerFlag[]; model: string };

export async function buildMpcCandidateProfile(args: { resumeText: string; transcriptText: string }): Promise<MpcBuiltProfile> {
  if (!args.resumeText.trim() && !args.transcriptText.trim()) throw new MpcProfileError("Add a resume or a call transcript first.");
  if (!env().GEMINI_API_KEY) throw new MpcProfileError("GEMINI_API_KEY is not set.");
  const [background, wants] = await Promise.all([
    buildPart("background", buildMpcProfilePrompt("background", args)),
    buildPart("wants", buildMpcProfilePrompt("wants", args)),
  ]);
  const profile = normalizeMpcCandidateProfile(mergeMpcProfileParts(background.json, wants.json));
  return { profile, flags: dealbreakerFlags(profile, args.transcriptText), model: wants.model };
}
