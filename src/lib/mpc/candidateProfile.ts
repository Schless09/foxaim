/**
 * Candidate profile: what a recruiter knows about a candidate after reading the resume and
 * the call. Client-safe (no server imports). See `portal/docs/mpc-matching-model.md`.
 *
 * Every fact is known (stated, with evidence), inferred (safe default, with basis) or unknown.
 * Normalization drops values without evidence to unknown so the matcher never scores a guess.
 */
import {
  COMPANY_SIZE_OPTIONS,
  companySizeBandsForHeadcount,
  companySizeLabel,
  normalizeCompanySizes,
  type CompanySizeBand,
} from "@/lib/mpc/shared/company-sizes";
import { MPC_SIGNAL_SETTINGS_ON, normalizeMpcSignalSettings, type MpcSignalSettings } from "@/lib/mpc/signalSettings";
import {
  ROLE_FAMILY_DESK_CLUSTERS,
  deskClusterForRoleFamily,
  roleFamilyDisplayLabel,
  type RoleFamily,
} from "@/lib/mpc/shared/role-families";

export type MpcFactState = "known" | "inferred" | "unknown";
export type MpcFactSource = "resume" | "transcript" | "recruiter" | "";

export type MpcFact<T> = {
  value: T | null;
  state: MpcFactState;
  evidence: string;
  source: MpcFactSource;
};

export const MPC_LEVELS = [
  "intern",
  "junior",
  "mid",
  "senior",
  "staff",
  "principal",
  "lead",
  "manager",
  "director",
  "vp",
  "c_level",
] as const;
export type MpcLevel = (typeof MPC_LEVELS)[number];

export const MPC_STAGES = [
  "pre_seed",
  "seed",
  "series_a",
  "series_b",
  "series_c_plus",
  "late_private",
  "public",
  "bootstrapped",
  "large_private",
  "nonprofit",
  "public_sector",
  "agency",
] as const;
export type MpcStage = (typeof MPC_STAGES)[number];

export const MPC_WORK_MODELS = ["remote", "hybrid", "onsite"] as const;
export type MpcWorkModel = (typeof MPC_WORK_MODELS)[number];

export const MPC_SCOPES = ["ic", "player_coach", "manager"] as const;
export type MpcWorkScope = (typeof MPC_SCOPES)[number];

export const MPC_BUILD_PHASES = ["zero_to_one", "scale", "mature", "turnaround"] as const;
export type MpcBuildPhase = (typeof MPC_BUILD_PHASES)[number];

export const MPC_SKILL_DEPTHS = ["core", "working", "familiar"] as const;
export type MpcSkillDepth = (typeof MPC_SKILL_DEPTHS)[number];

export const MPC_PROCESS_STATUSES = [
  "applied",
  "interviewing",
  "offer",
  "rejected",
  "submitted",
  "pitched",
  "declined",
] as const;
export type MpcProcessStatus = (typeof MPC_PROCESS_STATUSES)[number];

export const MPC_PROCESS_STATUS_LABELS: Record<MpcProcessStatus, string> = {
  applied: "applied",
  interviewing: "interviewing",
  offer: "offer",
  rejected: "rejected",
  submitted: "submitted",
  pitched: "already pitched",
  declined: "turned down",
};

export type MpcMoney = { amount: number; currency: string; period: "year" | "day" | "hour" };

export type MpcReason = { text: string; evidence: string; source: MpcFactSource };

export type MpcExperience = {
  title: string;
  company: string;
  start: string;
  end: string;
  current: boolean;
  level: MpcLevel | "";
  scope: MpcWorkScope | "";
  team_size: number | null;
  stage: MpcFact<MpcStage>;
  industry: string;
  company_size: string;
  founding: boolean;
  first_hire: boolean;
  build_phase: MpcBuildPhase | "";
  highlights: string[];
};

export type MpcSkill = { name: string; depth: MpcSkillDepth; last_used: string; evidence: string };

export type MpcProcess = { company: string; status: MpcProcessStatus; evidence: string };

export type MpcCandidateProfile = {
  version: 1;
  built_at: string;
  headline: string;
  current_title: string;
  current_company: string;
  location: MpcFact<string>;
  country: MpcFact<string>;
  specialism: MpcFact<string>;
  level: MpcFact<MpcLevel>;
  scope: MpcFact<MpcWorkScope>;
  years_experience: MpcFact<number>;
  experience: MpcExperience[];
  skills: MpcSkill[];
  domains: Array<{ name: string; evidence: string }>;
  wants: {
    roles: MpcFact<string[]>;
    industries: MpcFact<string[]>;
    /**
     * true: `industries` is a preference, and other industries still qualify (they just rank
     * below). false or unknown: only those industries; a known miss is Disqualified.
     */
    industries_open: MpcFact<boolean>;
    industries_avoid: MpcFact<string[]>;
    stages: MpcFact<MpcStage[]>;
    /** Same as industries_open, for stage, company size and work model. */
    stages_open: MpcFact<boolean>;
    company_sizes: MpcFact<string[]>;
    company_sizes_open: MpcFact<boolean>;
    work_model: MpcFact<MpcWorkModel[]>;
    work_model_open: MpcFact<boolean>;
    locations: MpcFact<string[]>;
    relocate: MpcFact<boolean>;
  };
  move: {
    push: MpcReason[];
    pull: MpcReason[];
    step_down_reason: MpcFact<string>;
  };
  logistics: {
    salary_floor: MpcFact<MpcMoney>;
    salary_target: MpcFact<MpcMoney>;
    notice: MpcFact<string>;
    needs_sponsorship: MpcFact<boolean>;
    other_processes: MpcFact<string[]>;
  };
  no_gos: MpcReason[];
  companies_in_process: MpcProcess[];
  /** Companies the recruiter removed from "in process"; rebuilds must not add them back. */
  dismissed_in_process: string[];
  /**
   * Recruiter order of ranking criteria (role, industry, stage, …). Empty means the default.
   * Reorder changes the qualified list, not the score formula.
   */
  match_priority: string[];
  /**
   * Which extra signals to look for (peopleSignals.ts): new hiring managers and openings
   * (paid, People Moves) and recent funding (free) at companies they'd want. Off by default.
   */
  signal_settings: MpcSignalSettings;
};

export const MPC_RECRUITER_EVIDENCE = "Confirmed by recruiter";

/** The wants a miss can disqualify on, and the fact that turns that off for each. */
export const MPC_OPEN_WANT_FIELDS = {
  industry: "industries_open",
  company_size: "company_sizes_open",
  stage: "stages_open",
  work_model: "work_model_open",
} as const;

export type MpcOpenableWant = keyof typeof MPC_OPEN_WANT_FIELDS;

/**
 * This want is a preference, not a requirement (stated, inferred, or set by the recruiter): a
 * company that misses it stays qualified and is not marked down; one that hits it still ranks
 * higher. Unknown means a requirement, as before the switch existed.
 */
export function mpcWantIsOpen(profile: MpcCandidateProfile | null, want: MpcOpenableWant): boolean {
  const fact = profile?.wants[MPC_OPEN_WANT_FIELDS[want]];
  return Boolean(fact && fact.state !== "unknown" && fact.value === true);
}

/** The want each switch governs. */
const MPC_OPENABLE_WANT_VALUE = {
  industry: "industries",
  company_size: "company_sizes",
  stage: "stages",
  work_model: "work_model",
} as const;

/** The recruiter set this switch to "Can disqualify" (not just left the default). */
export function mpcWantSetToDisqualify(profile: MpcCandidateProfile | null, want: MpcOpenableWant): boolean {
  const fact = profile?.wants[MPC_OPEN_WANT_FIELDS[want]];
  return Boolean(fact && fact.state === "known" && fact.value === false);
}

/**
 * Whether a miss on this want sends a company to Disqualified: the one rule for job posts,
 * signal companies and the switch on screen. "Preference only" never does. "Can disqualify"
 * set by the recruiter does, even on a want we inferred. Left at the default, only a want the
 * candidate stated does: an inferred one is our guess, so a miss only ranks lower.
 */
export function mpcWantDisqualifies(profile: MpcCandidateProfile | null, want: MpcOpenableWant): boolean {
  if (!profile || mpcWantIsOpen(profile, want)) return false;
  const fact = profile.wants[MPC_OPENABLE_WANT_VALUE[want]];
  const value = fact.state === "unknown" ? null : (fact.value as unknown[] | null);
  if (!value || !value.length) return false;
  return fact.state === "known" || mpcWantSetToDisqualify(profile, want);
}

export function mpcIndustriesOpen(profile: MpcCandidateProfile | null): boolean {
  return mpcWantIsOpen(profile, "industry");
}

export function unknownFact<T>(): MpcFact<T> {
  return { value: null, state: "unknown", evidence: "", source: "" };
}

export function recruiterFact<T>(value: T | null): MpcFact<T> {
  if (value === null || isEmptyValue(value)) return unknownFact<T>();
  return { value, state: "known", evidence: MPC_RECRUITER_EVIDENCE, source: "recruiter" };
}

function isEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return !value.trim();
  if (typeof value === "number") return !Number.isFinite(value);
  return false;
}

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

function str(raw: unknown, max = 300): string {
  const text = typeof raw === "string" ? raw.trim() : typeof raw === "number" ? String(raw) : "";
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function strList(raw: unknown, maxItems = 20, maxLen = 120): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const text = str(item, maxLen);
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
}

function enumValue<T extends string>(raw: unknown, allowed: readonly T[]): T | null {
  const text = str(raw).toLowerCase().replace(/[\s-]+/g, "_");
  const list = allowed as readonly string[];
  if (list.includes(text)) return text as T;
  const compact = text.replace(/_/g, "");
  return list.includes(compact) ? (compact as T) : null;
}

function enumList<T extends string>(raw: unknown, allowed: readonly T[]): T[] {
  if (!Array.isArray(raw)) return [];
  const out: T[] = [];
  for (const item of raw) {
    const value = enumValue(item, allowed);
    if (value && !out.includes(value)) out.push(value);
  }
  return out;
}

function source(raw: unknown): MpcFactSource {
  const text = str(raw).toLowerCase();
  return text === "resume" || text === "transcript" || text === "recruiter" ? text : "";
}

function boolOrNull(raw: unknown): boolean | null {
  if (typeof raw === "boolean") return raw;
  const text = str(raw).toLowerCase();
  if (text === "true" || text === "yes") return true;
  if (text === "false" || text === "no") return false;
  return null;
}

function numberOrNull(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : Number(str(raw).replace(/[,_\s]/g, ""));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function money(raw: unknown): MpcMoney | null {
  const record = asRecord(raw);
  const amount = numberOrNull(record.amount);
  if (amount === null || amount <= 0) return null;
  const currency = str(record.currency, 8).toUpperCase() || "USD";
  const period = enumValue(record.period, ["year", "day", "hour"] as const) || "year";
  return { amount, currency, period };
}

// ── Readers for the shapes the model actually sends ──────────────────────
// The model gets facts right but not always in the exact shape asked for. Each reader below
// takes the shapes seen from it, so a correct fact is never dropped for its formatting.

/**
 * Salary fact. Asked for as `value: {amount, currency, period}`; usually arrives as
 * `value: 300000` with currency and period beside it on the fact, or as text ("95k", "£650/day").
 */
function moneyFact(raw: unknown): MpcFact<MpcMoney> {
  const record = asRecord(raw);
  const value = record.value;
  if (value === null || value === undefined || (value && typeof value === "object")) return fact(raw, money);
  const parsed = typeof value === "number" ? { amount: value, currency: "", period: "" } : parseMoneyAnswer(value);
  if (!parsed) return fact(raw, money);
  const currency = str(record.currency, 8) || parsed.currency;
  const period = str(record.period, 8) || parsed.period;
  return fact({ ...record, value: { amount: parsed.amount, currency, period } }, money);
}

const LATER_SERIES = /^series_?([c-z])(_?plus)?$/;

/** A stage, accepting "series_c", "Series D" and the like as Series C+ (the app has one band for them). */
function stageValue(raw: unknown): MpcStage | null {
  const direct = enumValue(raw, MPC_STAGES);
  if (direct) return direct;
  const text = str(raw).toLowerCase().replace(/[\s-]+/g, "_");
  return LATER_SERIES.test(text) ? "series_c_plus" : null;
}

function stageList(raw: unknown): MpcStage[] {
  if (!Array.isArray(raw)) return [];
  const out: MpcStage[] = [];
  for (const item of raw) {
    const stage = stageValue(item);
    if (stage && !out.includes(stage)) out.push(stage);
  }
  return out;
}

function headcount(text: string): number | null {
  const match = text.match(/^(\d+(?:\.\d+)?)(k)?$/);
  if (!match) return null;
  return Math.round(Number(match[1]) * (match[2] ? 1000 : 1));
}

/**
 * Company size bands from what the model wrote: a band ("51-200"), or a headcount range in
 * any common form ("50-500", "50 to 500", "1,000–5,000", "200+", "10k+", "under 200").
 */
export function mpcCompanySizeBands(raw: unknown): CompanySizeBand[] {
  const items = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
  const out: CompanySizeBand[] = [];
  const add = (bands: CompanySizeBand[]) => {
    for (const band of bands) if (!out.includes(band)) out.push(band);
  };
  for (const item of items) {
    const known = normalizeCompanySizes([str(item, 40)]);
    if (known.length) {
      add(known);
      continue;
    }
    const text = str(item, 40)
      .toLowerCase()
      .replace(/,/g, "")
      .replace(/\b(employees?|people|staff|headcount)\b/g, "")
      .replace(/[–—]/g, "-")
      .replace(/\s+/g, " ")
      .trim();
    const range = text.match(/^(\d+(?:\.\d+)?k?)\s*(?:-|to)\s*(\d+(?:\.\d+)?k?)$/);
    const above = text.match(/^(?:(\d+(?:\.\d+)?k?)\s*\+|(?:over|more than|above|>)\s*(\d+(?:\.\d+)?k?))$/);
    const below = text.match(/^(?:under|less than|fewer than|below|up to|<)\s*(\d+(?:\.\d+)?k?)$/);
    if (range) {
      const min = headcount(range[1]!);
      const max = headcount(range[2]!);
      if (min !== null && max !== null) add(companySizeBandsForHeadcount(min, max));
    } else if (above) {
      const min = headcount((above[1] || above[2])!);
      if (min !== null) add(companySizeBandsForHeadcount(min, Number.POSITIVE_INFINITY));
    } else if (below) {
      const max = headcount(below[1]!);
      if (max !== null) add(companySizeBandsForHeadcount(1, /^up to/.test(text) ? max : max - 1));
    } else {
      const single = headcount(text);
      if (single !== null) add(companySizeBandsForHeadcount(single, single));
    }
  }
  return out;
}

/** One company's size: the band its stated headcount sits in (the middle one for a wide range). */
function oneCompanySize(raw: unknown): string {
  const bands = mpcCompanySizeBands(str(raw, 40));
  return bands[Math.floor((bands.length - 1) / 2)] || "";
}

/** Text from a list item that should have been a string: {text|description|...} objects too. */
function itemText(item: unknown, keys: readonly string[], max: number): string {
  if (typeof item === "string" || typeof item === "number") return str(item, max);
  const record = asRecord(item);
  for (const key of keys) {
    const text = str(record[key], max);
    if (text) return text;
  }
  return "";
}

function textList(raw: unknown, keys: readonly string[], maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(raw)) return [];
  return strList(
    raw.map((item) => itemText(item, keys, maxLen)),
    maxItems,
    maxLen
  );
}

const HIGHLIGHT_KEYS = ["text", "description", "highlight", "achievement", "summary", "value"] as const;
const COMPANY_KEYS = ["company", "name", "company_name"] as const;

/** Companies they're interviewing with: names, or {company, stage} records. "None" means none. */
function processNames(raw: unknown): string[] | null {
  if (typeof raw === "string") {
    if (/^\s*(none|no|n\/a)\s*\.?\s*$/i.test(raw)) return [];
    return strList(raw.split(/[,;\n]/).map((part) => part.trim()), 10);
  }
  if (!Array.isArray(raw)) return null;
  return textList(raw, COMPANY_KEYS, 10, 120);
}

/**
 * Evidence guardrail: a known or inferred value with no quote or basis is a guess, so it
 * becomes unknown. Empty values are unknown too (except explicit empty lists the candidate
 * stated, e.g. "not interviewing anywhere else").
 */
function fact<T>(
  raw: unknown,
  parseValue: (value: unknown) => T | null,
  opts: { allowEmptyList?: boolean } = {}
): MpcFact<T> {
  const record = asRecord(raw);
  const state = enumValue(record.state, ["known", "inferred", "unknown"] as const) || "unknown";
  const evidence = str(record.evidence, 400);
  const factSource = source(record.source);
  if (state === "unknown") return unknownFact<T>();
  if (!evidence && factSource !== "recruiter") return unknownFact<T>();
  const value = parseValue(record.value);
  if (value === null) return unknownFact<T>();
  if (Array.isArray(value) && !value.length && !(opts.allowEmptyList && state === "known")) {
    return unknownFact<T>();
  }
  if (typeof value === "string" && !value.trim()) return unknownFact<T>();
  return {
    value,
    state,
    evidence: factSource === "recruiter" && !evidence ? MPC_RECRUITER_EVIDENCE : evidence,
    source: factSource,
  };
}

function reasons(raw: unknown, max = 8): MpcReason[] {
  if (!Array.isArray(raw)) return [];
  const out: MpcReason[] = [];
  for (const item of raw) {
    const record = asRecord(item);
    const text = str(record.text, 240);
    const evidence = str(record.evidence, 400);
    const reasonSource = source(record.source);
    if (!text || (!evidence && reasonSource !== "recruiter")) continue;
    out.push({ text, evidence: evidence || MPC_RECRUITER_EVIDENCE, source: reasonSource });
    if (out.length >= max) break;
  }
  return out;
}

function experience(raw: unknown): MpcExperience[] {
  if (!Array.isArray(raw)) return [];
  const out: MpcExperience[] = [];
  for (const item of raw) {
    const record = asRecord(item);
    const title = str(record.title, 160);
    const company = str(record.company, 160);
    if (!title && !company) continue;
    const teamSize = numberOrNull(record.team_size);
    out.push({
      title,
      company,
      start: str(record.start, 10),
      end: str(record.end, 10),
      current: boolOrNull(record.current) === true,
      level: enumValue(record.level, MPC_LEVELS) || "",
      scope: enumValue(record.scope, MPC_SCOPES) || "",
      team_size: teamSize && teamSize > 0 ? Math.round(teamSize) : null,
      stage: fact(record.stage, stageValue),
      industry: str(record.industry, 80),
      company_size: oneCompanySize(record.company_size),
      founding: boolOrNull(record.founding) === true,
      first_hire: boolOrNull(record.first_hire) === true,
      build_phase: enumValue(record.build_phase, MPC_BUILD_PHASES) || "",
      highlights: textList(record.highlights, HIGHLIGHT_KEYS, 4, 200),
    });
    if (out.length >= 15) break;
  }
  return out;
}

function skills(raw: unknown): MpcSkill[] {
  if (!Array.isArray(raw)) return [];
  const out: MpcSkill[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const record = asRecord(item);
    const name = str(record.name, 60);
    const evidence = str(record.evidence, 300);
    const key = name.toLowerCase();
    if (!name || !evidence || seen.has(key)) continue;
    seen.add(key);
    out.push({
      name,
      depth: enumValue(record.depth, MPC_SKILL_DEPTHS) || "working",
      last_used: str(record.last_used, 10),
      evidence,
    });
    if (out.length >= 30) break;
  }
  return out;
}

function domains(raw: unknown): Array<{ name: string; evidence: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ name: string; evidence: string }> = [];
  for (const item of raw) {
    const record = asRecord(item);
    const name = str(record.name, 80);
    const evidence = str(record.evidence, 300);
    if (!name || !evidence) continue;
    out.push({ name, evidence });
    if (out.length >= 12) break;
  }
  return out;
}

function processes(raw: unknown): MpcProcess[] {
  if (!Array.isArray(raw)) return [];
  const out: MpcProcess[] = [];
  for (const item of raw) {
    const record = asRecord(item);
    const company = str(record.company, 160);
    const evidence = str(record.evidence, 300);
    const status = enumValue(record.status, MPC_PROCESS_STATUSES);
    // No concrete status means a passing mention, which must not block pitching the company.
    if (!company || !evidence || !status) continue;
    out.push({ company, status, evidence });
    if (out.length >= 20) break;
  }
  return out;
}

const stringValue = (v: unknown) => str(v, 160) || null;

const companyKey = (name: string) => name.trim().toLowerCase();

function withoutDismissed(rows: MpcProcess[], dismissed: string[]): MpcProcess[] {
  const blocked = new Set(dismissed.map(companyKey));
  return rows.filter((row) => !blocked.has(companyKey(row.company)));
}

/** Recruiter says this company is not actually in play, so it can be pitched again. */
export function dismissInProcessCompany(profile: MpcCandidateProfile, company: string): MpcCandidateProfile {
  const name = str(company, 160);
  if (!name) return profile;
  const dismissed = profile.dismissed_in_process.some((row) => companyKey(row) === companyKey(name))
    ? profile.dismissed_in_process
    : [...profile.dismissed_in_process, name];
  return {
    ...profile,
    dismissed_in_process: dismissed,
    companies_in_process: withoutDismissed(profile.companies_in_process, dismissed),
  };
}

export function normalizeMpcCandidateProfile(raw: unknown): MpcCandidateProfile {
  const record = asRecord(raw);
  const wants = asRecord(record.wants);
  const move = asRecord(record.move);
  const logistics = asRecord(record.logistics);
  const sponsorship = fact(logistics.needs_sponsorship, boolOrNull);
  const dismissed = strList(record.dismissed_in_process, 50, 160);
  return {
    version: 1,
    built_at: str(record.built_at, 40),
    headline: str(record.headline, 280),
    current_title: str(record.current_title, 160),
    current_company: str(record.current_company, 160),
    location: fact(record.location, stringValue),
    country: fact(record.country, stringValue),
    specialism: fact(record.specialism, stringValue),
    level: fact(record.level, (v) => enumValue(v, MPC_LEVELS)),
    scope: fact(record.scope, (v) => enumValue(v, MPC_SCOPES)),
    years_experience: fact(record.years_experience, numberOrNull),
    experience: experience(record.experience),
    skills: skills(record.skills),
    domains: domains(record.domains),
    wants: {
      roles: fact(wants.roles, (v) => strList(v, 10)),
      industries: fact(wants.industries, (v) => strList(v, 10)),
      industries_open: fact(wants.industries_open, boolOrNull),
      industries_avoid: fact(wants.industries_avoid, (v) => strList(v, 10)),
      stages: fact(wants.stages, stageList),
      stages_open: fact(wants.stages_open, boolOrNull),
      company_sizes: fact(wants.company_sizes, mpcCompanySizeBands),
      company_sizes_open: fact(wants.company_sizes_open, boolOrNull),
      work_model: fact(wants.work_model, (v) => enumList(v, MPC_WORK_MODELS)),
      work_model_open: fact(wants.work_model_open, boolOrNull),
      locations: fact(wants.locations, (v) => strList(v, 10)),
      relocate: fact(wants.relocate, boolOrNull),
    },
    move: {
      push: reasons(move.push),
      pull: reasons(move.pull),
      step_down_reason: fact(move.step_down_reason, (v) => str(v, 240) || null),
    },
    logistics: {
      salary_floor: moneyFact(logistics.salary_floor),
      salary_target: moneyFact(logistics.salary_target),
      notice: fact(logistics.notice, (v) => str(v, 80) || null),
      // Visa is never inferred from a transcript: only a stated need, the resume placing them
      // in another country, or the recruiter's answer counts.
      needs_sponsorship:
        sponsorship.state === "inferred" && sponsorship.source !== "resume" ? unknownFact() : sponsorship,
      other_processes: fact(logistics.other_processes, processNames, { allowEmptyList: true }),
    },
    no_gos: reasons(record.no_gos),
    companies_in_process: withoutDismissed(processes(record.companies_in_process), dismissed),
    dismissed_in_process: dismissed,
    match_priority: strList(record.match_priority, 12, 40),
    signal_settings: normalizeMpcSignalSettings(record.signal_settings),
  };
}

/** The saved profile: foxaim stores it flat in `mpc_candidates.profile`; the old app nested it under `candidate_profile`. */
export function readStoredMpcCandidateProfile(profileJson: unknown): MpcCandidateProfile | null {
  const record = asRecord(profileJson);
  const nested = record.candidate_profile;
  if (nested && typeof nested === "object") return normalizeMpcCandidateProfile(nested);
  if (!("wants" in record) && !("experience" in record) && !("version" in record)) return null;
  return normalizeMpcCandidateProfile(record);
}

// ── Editable fields and questions for next call ─────────────────────────

/** Every fact a recruiter can set or correct. Questions for next call are a subset. */
export type MpcFieldId =
  | "specialism"
  | "level"
  | "scope"
  | "years_experience"
  | "location"
  | "roles"
  | "industries"
  | "industries_open"
  | "stages_open"
  | "company_sizes_open"
  | "work_model_open"
  | "industries_avoid"
  | "stages"
  | "company_sizes"
  | "work_model"
  | "locations"
  | "relocate"
  | "salary_floor"
  | "salary_target"
  | "notice"
  | "needs_sponsorship"
  | "other_processes"
  | "step_down_reason"
  | "push"
  | "domains"
  | "core_skills"
  | "other_skills";

export type MpcQuestionId = Extract<
  MpcFieldId,
  | "work_model"
  | "salary_floor"
  | "stages"
  | "company_sizes"
  | "push"
  | "notice"
  | "other_processes"
  | "relocate"
  | "locations"
  | "needs_sponsorship"
>;

/** `list` is comma-separated free text; `single`/`multi` pick from `options`. */
/** Notice period choices (also what a typed answer is matched to). */
export const MPC_NOTICE_OPTIONS = ["Immediately", "1 week", "2 weeks", "3 weeks", "4 weeks", "1 month", "2 months", "3 months"] as const;

export type MpcFieldKind = "single" | "multi" | "money" | "text" | "list" | "number";

export type MpcField = {
  id: MpcFieldId;
  label: string;
  kind: MpcFieldKind;
  options: Array<{ value: string; label: string }>;
  placeholder?: string;
};

export type MpcQuestion = MpcField & { id: MpcQuestionId };

export const MPC_STAGE_LABELS: Record<MpcStage, string> = {
  pre_seed: "Pre-seed",
  seed: "Seed",
  series_a: "Series A",
  series_b: "Series B",
  series_c_plus: "Series C+",
  late_private: "Late-stage private",
  public: "Public",
  bootstrapped: "Bootstrapped",
  large_private: "Large private",
  nonprofit: "Nonprofit",
  public_sector: "Public sector",
  agency: "Agency",
};

export const MPC_LEVEL_LABELS: Record<MpcLevel, string> = {
  intern: "Intern",
  junior: "Junior",
  mid: "Mid-level",
  senior: "Senior",
  staff: "Staff",
  principal: "Principal",
  lead: "Lead",
  manager: "Manager",
  director: "Director",
  vp: "VP",
  c_level: "C-level",
};

export const MPC_WORK_MODEL_LABELS: Record<MpcWorkModel, string> = {
  remote: "Remote",
  hybrid: "Hybrid",
  onsite: "On-site",
};

export const MPC_SCOPE_LABELS: Record<MpcWorkScope, string> = {
  ic: "Individual contributor",
  player_coach: "Player-coach",
  manager: "People manager",
};

export const MPC_INDUSTRIES_ONLY_LABEL = "Only these industries";
export const MPC_INDUSTRIES_OPEN_LABEL = "Open to other industries";

const MUST_OR_PREFERENCE = [
  { value: "no", label: "Can disqualify" },
  { value: "yes", label: "Preference only" },
];

const YES_NO = [
  { value: "yes", label: "Yes" },
  { value: "no", label: "No" },
];

const FIELDS: Record<MpcFieldId, MpcField> = {
  specialism: { id: "specialism", label: "Specialism", kind: "text", options: [], placeholder: "e.g. Backend engineer" },
  level: {
    id: "level",
    label: "Level",
    kind: "single",
    options: MPC_LEVELS.map((value) => ({ value, label: MPC_LEVEL_LABELS[value] })),
  },
  scope: {
    id: "scope",
    label: "Scope",
    kind: "single",
    options: MPC_SCOPES.map((value) => ({ value, label: MPC_SCOPE_LABELS[value] })),
  },
  years_experience: { id: "years_experience", label: "Years of experience", kind: "number", options: [], placeholder: "e.g. 8" },
  location: { id: "location", label: "Based in", kind: "text", options: [], placeholder: "e.g. Chicago, IL" },
  roles: { id: "roles", label: "Roles", kind: "list", options: [], placeholder: "e.g. Senior Backend Engineer, Staff Engineer" },
  industries: { id: "industries", label: "Industries", kind: "list", options: [], placeholder: "e.g. Health tech, Fintech" },
  industries_open: {
    id: "industries_open",
    label: "Other industries",
    kind: "single",
    options: [
      { value: "no", label: MPC_INDUSTRIES_ONLY_LABEL },
      { value: "yes", label: MPC_INDUSTRIES_OPEN_LABEL },
    ],
  },
  stages_open: { id: "stages_open", label: "Other stages", kind: "single", options: MUST_OR_PREFERENCE },
  company_sizes_open: { id: "company_sizes_open", label: "Other company sizes", kind: "single", options: MUST_OR_PREFERENCE },
  work_model_open: { id: "work_model_open", label: "Other work models", kind: "single", options: MUST_OR_PREFERENCE },
  industries_avoid: { id: "industries_avoid", label: "Avoid", kind: "list", options: [], placeholder: "e.g. Crypto" },
  stages: {
    id: "stages",
    label: "Which company stages would they join?",
    kind: "multi",
    options: MPC_STAGES.map((value) => ({ value, label: MPC_STAGE_LABELS[value] })),
  },
  company_sizes: {
    id: "company_sizes",
    label: "Company size",
    kind: "multi",
    options: COMPANY_SIZE_OPTIONS.map((option) => ({ value: option.value, label: option.label })),
  },
  work_model: {
    id: "work_model",
    label: "Remote, hybrid or on-site?",
    kind: "multi",
    options: MPC_WORK_MODELS.map((value) => ({ value, label: MPC_WORK_MODEL_LABELS[value] })),
  },
  locations: { id: "locations", label: "Locations", kind: "list", options: [], placeholder: "e.g. New York, Remote (US)" },
  relocate: { id: "relocate", label: "Open to relocating?", kind: "single", options: YES_NO },
  salary_floor: { id: "salary_floor", label: "Lowest base salary they'd accept?", kind: "money", options: [], placeholder: "e.g. 150000" },
  salary_target: { id: "salary_target", label: "Salary target", kind: "money", options: [], placeholder: "e.g. 180000" },
  notice: {
    id: "notice",
    label: "Notice period?",
    kind: "single",
    options: MPC_NOTICE_OPTIONS.map((value) => ({ value, label: value })),
  },
  needs_sponsorship: {
    id: "needs_sponsorship",
    label: "Do they need visa sponsorship?",
    kind: "single",
    options: [
      { value: "no", label: "No, has right to work" },
      { value: "yes", label: "Yes, needs sponsorship" },
    ],
  },
  other_processes: {
    id: "other_processes",
    label: "Interviewing anywhere else?",
    kind: "list",
    options: [{ value: "none", label: "No other processes" }],
    placeholder: "Companies, comma separated",
  },
  step_down_reason: { id: "step_down_reason", label: "Step down", kind: "text", options: [] },
  push: { id: "push", label: "Why are they looking to move?", kind: "text", options: [] },
  domains: { id: "domains", label: "Domain", kind: "list", options: [], placeholder: "e.g. Health tech, Fintech" },
  core_skills: {
    id: "core_skills",
    label: "Core skills",
    kind: "list",
    options: [],
    placeholder: "e.g. Python, React",
  },
  other_skills: {
    id: "other_skills",
    label: "Also used",
    kind: "list",
    options: [],
    placeholder: "e.g. AWS, PostgreSQL",
  },
};

/** Ordered by how much the answer changes who they can be pitched to. */
const QUESTION_ORDER: MpcQuestionId[] = [
  "work_model",
  "salary_floor",
  "stages",
  "company_sizes",
  "push",
  "notice",
  "other_processes",
  "relocate",
  "locations",
  "needs_sponsorship",
];

/** Asked as a question, a field can read differently from its row label. */
const QUESTION_LABELS: Partial<Record<MpcQuestionId, string>> = {
  locations: "Where would they move to?",
};

/** The stage question only offers the venture ladder; editing offers every stage. */
const STAGE_QUESTION_VALUES = new Set<string>(["pre_seed", "seed", "series_a", "series_b", "series_c_plus", "late_private", "public"]);

export function mpcField(id: MpcFieldId): MpcField {
  return FIELDS[id];
}

export function isMpcFieldId(raw: unknown): raw is MpcFieldId {
  return typeof raw === "string" && Object.prototype.hasOwnProperty.call(FIELDS, raw);
}

function questionIsOpen(profile: MpcCandidateProfile, id: MpcQuestionId): boolean {
  switch (id) {
    case "work_model":
      return profile.wants.work_model.state === "unknown";
    case "salary_floor":
      return profile.logistics.salary_floor.state === "unknown" && profile.logistics.salary_target.state === "unknown";
    case "stages":
      return profile.wants.stages.state === "unknown";
    case "company_sizes":
      return profile.wants.company_sizes.state === "unknown";
    case "push":
      // Either leaving-because or drawn-to means "Why they're moving" is already filled.
      return !profile.move.push.length && !profile.move.pull.length;
    case "notice":
      return profile.logistics.notice.state === "unknown";
    case "other_processes":
      return profile.logistics.other_processes.state === "unknown" && !profile.companies_in_process.length;
    case "relocate": {
      const models = profile.wants.work_model.value || [];
      const remoteOnly = models.length > 0 && models.every((model) => model === "remote");
      return profile.wants.relocate.state === "unknown" && !remoteOnly;
    }
    case "locations":
      // Open to moving with nowhere named: searches fall back to where they live now.
      return (
        profile.wants.relocate.state !== "unknown" &&
        profile.wants.relocate.value === true &&
        profile.wants.locations.state === "unknown"
      );
    case "needs_sponsorship":
      return profile.logistics.needs_sponsorship.state === "unknown";
  }
}

export function openMpcQuestions(profile: MpcCandidateProfile | null): MpcQuestion[] {
  if (!profile) return [];
  return QUESTION_ORDER.filter((id) => questionIsOpen(profile, id)).map((id) => {
    const field = FIELDS[id];
    return {
      ...field,
      id,
      label: QUESTION_LABELS[id] || field.label,
      options: id === "stages" ? field.options.filter((option) => STAGE_QUESTION_VALUES.has(option.value)) : field.options,
    };
  });
}

const yesNo = (value: boolean | null) => (value === null ? "" : value ? "yes" : "no");

/** Current value in the editor's shape: option values for single/multi, text otherwise. */
export function mpcFieldInitial(profile: MpcCandidateProfile, id: MpcFieldId): string | string[] {
  const { wants, logistics } = profile;
  switch (id) {
    case "specialism":
      return profile.specialism.value || "";
    case "level":
      return profile.level.value || "";
    case "scope":
      return profile.scope.value || "";
    case "years_experience":
      return profile.years_experience.value === null ? "" : String(profile.years_experience.value);
    case "location":
      return profile.location.value || "";
    case "roles":
    case "industries":
    case "industries_avoid":
    case "locations":
      return (wants[id].value || []).join(", ");
    case "stages":
    case "company_sizes":
    case "work_model":
      return [...(wants[id].value || [])];
    case "relocate":
      return yesNo(wants.relocate.value);
    case "industries_open":
    case "stages_open":
    case "company_sizes_open":
    case "work_model_open": {
      // Unknown shows as the default it behaves as.
      const fact = wants[id];
      return fact.state !== "unknown" && fact.value === true ? "yes" : "no";
    }
    case "salary_floor":
    case "salary_target":
      // The editor takes a plain number ("150000").
      return logistics[id].value ? String(Math.round(logistics[id].value.amount)) : "";
    case "notice":
      return logistics.notice.value || "";
    case "needs_sponsorship":
      return yesNo(logistics.needs_sponsorship.value);
    case "other_processes":
      return (logistics.other_processes.value || []).join(", ");
    case "step_down_reason":
      return profile.move.step_down_reason.value || "";
    case "push":
      return profile.move.push.find((reason) => reason.source === "recruiter")?.text || "";
    case "domains":
      return profile.domains.map((domain) => domain.name).join(", ");
    case "core_skills":
      return profile.skills
        .filter((skill) => skill.depth === "core")
        .map((skill) => skill.name)
        .join(", ");
    case "other_skills":
      return profile.skills
        .filter((skill) => skill.depth !== "core")
        .map((skill) => skill.name)
        .join(", ");
  }
}

function parseMoneyAnswer(raw: unknown): MpcMoney | null {
  if (raw && typeof raw === "object") return money(raw);
  const text = str(raw).toLowerCase();
  if (!text) return null;
  const match = text.match(/([£$€])?\s*([\d.,]+)\s*(k|m)?/);
  if (!match) return null;
  let amount = Number(match[2].replace(/,/g, ""));
  if (!Number.isFinite(amount) || amount <= 0) return null;
  if (match[3] === "k") amount *= 1000;
  if (match[3] === "m") amount *= 1_000_000;
  const currency =
    match[1] === "£" || /gbp/.test(text) ? "GBP" : match[1] === "€" || /eur/.test(text) ? "EUR" : "USD";
  const period = /hour|\/h\b|ph\b/.test(text) ? "hour" : /day|\/d\b|pd\b/.test(text) ? "day" : "year";
  return { amount, currency, period };
}

function answerList(raw: unknown): string[] {
  if (Array.isArray(raw)) return strList(raw);
  return strList(
    str(raw, 500)
      .split(/[,;\n]/)
      .map((part) => part.trim())
  );
}

function answerEnumList<T extends string>(raw: unknown, allowed: readonly T[]): T[] | null {
  const values = enumList(Array.isArray(raw) ? raw : answerList(raw), allowed);
  return values.length ? values : null;
}

/**
 * Recruiter answer or correction → known fact (source recruiter). `null` / empty clears it back
 * to unknown so a wrong answer can be undone.
 */
export function applyMpcAnswer(
  profile: MpcCandidateProfile,
  id: MpcFieldId,
  answer: unknown
): MpcCandidateProfile {
  const next: MpcCandidateProfile = {
    ...profile,
    wants: { ...profile.wants },
    move: { ...profile.move },
    logistics: { ...profile.logistics },
  };
  const listOrNull = (raw: unknown) => {
    const values = answerList(raw);
    return values.length ? values : null;
  };
  switch (id) {
    case "specialism":
      next.specialism = recruiterFact(str(answer, 160) || null);
      break;
    case "level":
      next.level = recruiterFact(enumValue(answer, MPC_LEVELS));
      break;
    case "scope":
      next.scope = recruiterFact(enumValue(answer, MPC_SCOPES));
      break;
    case "years_experience":
      next.years_experience = recruiterFact(numberOrNull(answer));
      break;
    case "location":
      next.location = recruiterFact(str(answer, 160) || null);
      break;
    case "roles":
    case "industries":
    case "industries_avoid":
    case "locations":
      next.wants[id] = recruiterFact(listOrNull(answer));
      break;
    case "stages":
      next.wants.stages = recruiterFact(answerEnumList(answer, MPC_STAGES));
      break;
    case "company_sizes": {
      const sizes = normalizeCompanySizes(Array.isArray(answer) ? answer.map(String) : answerList(answer));
      next.wants.company_sizes = recruiterFact(sizes.length ? sizes : null);
      break;
    }
    case "work_model":
      next.wants.work_model = recruiterFact(answerEnumList(answer, MPC_WORK_MODELS));
      break;
    case "relocate":
      next.wants.relocate = recruiterFact(boolOrNull(answer));
      break;
    case "industries_open":
    case "stages_open":
    case "company_sizes_open":
    case "work_model_open":
      next.wants[id] = recruiterFact(boolOrNull(answer));
      break;
    case "salary_floor":
    case "salary_target":
      next.logistics[id] = recruiterFact(parseMoneyAnswer(answer));
      break;
    case "notice":
      next.logistics.notice = recruiterFact(str(answer, 80) || null);
      break;
    case "needs_sponsorship":
      next.logistics.needs_sponsorship = recruiterFact(boolOrNull(answer));
      break;
    case "other_processes": {
      const text = Array.isArray(answer) ? answer.join(", ") : str(answer, 500);
      if (!text) next.logistics.other_processes = unknownFact();
      else if (text.toLowerCase() === "none") {
        next.logistics.other_processes = {
          value: [],
          state: "known",
          evidence: MPC_RECRUITER_EVIDENCE,
          source: "recruiter",
        };
      } else next.logistics.other_processes = recruiterFact(answerList(text));
      break;
    }
    case "step_down_reason":
      next.move.step_down_reason = recruiterFact(str(answer, 240) || null);
      break;
    case "push": {
      const text = str(answer, 240);
      const kept = profile.move.push.filter((reason) => reason.source !== "recruiter");
      next.move.push = text
        ? [...kept, { text, evidence: MPC_RECRUITER_EVIDENCE, source: "recruiter" }]
        : kept;
      break;
    }
    case "domains":
      next.domains = (listOrNull(answer) || []).map((name) => ({
        name,
        evidence: MPC_RECRUITER_EVIDENCE,
      }));
      break;
    case "core_skills": {
      const names = listOrNull(answer) || [];
      const rest = profile.skills.filter((skill) => skill.depth !== "core");
      next.skills = [
        ...rest,
        ...names.map((name) => ({
          name,
          depth: "core" as const,
          last_used: "",
          evidence: MPC_RECRUITER_EVIDENCE,
        })),
      ];
      break;
    }
    case "other_skills": {
      const names = listOrNull(answer) || [];
      const core = profile.skills.filter((skill) => skill.depth === "core");
      next.skills = [
        ...core,
        ...names.map((name) => ({
          name,
          depth: "working" as const,
          last_used: "",
          evidence: MPC_RECRUITER_EVIDENCE,
        })),
      ];
      break;
    }
  }
  return next;
}

export type MpcAnswer = { field_id: MpcFieldId; answer: unknown };

/**
 * `[{ field_id, answer }]` from a request body. Null when it isn't a list or names a field
 * that doesn't exist, so one bad row can't silently drop a recruiter's edit.
 */
export function readMpcAnswers(raw: unknown): MpcAnswer[] | null {
  if (!Array.isArray(raw)) return null;
  const out: MpcAnswer[] = [];
  for (const item of raw) {
    const record = asRecord(item);
    if (!isMpcFieldId(record.field_id)) return null;
    out.push({ field_id: record.field_id, answer: record.answer ?? null });
  }
  return out;
}

/** Several answers in one go (review → Start matching), applied in order. */
export function applyMpcAnswers(profile: MpcCandidateProfile, answers: MpcAnswer[]): MpcCandidateProfile {
  return answers.reduce((next, { field_id, answer }) => applyMpcAnswer(next, field_id, answer), profile);
}

/** A fresh build from new documents must not undo what the recruiter confirmed or corrected. */
export function carryRecruiterFacts(
  previous: MpcCandidateProfile | null,
  next: MpcCandidateProfile
): MpcCandidateProfile {
  if (!previous) return next;
  const keep = <T>(prev: MpcFact<T>, fresh: MpcFact<T>) => (prev.source === "recruiter" ? prev : fresh);
  const dismissed = [...new Set([...previous.dismissed_in_process, ...next.dismissed_in_process])];
  const wantsKeys = Object.keys(next.wants) as Array<keyof MpcCandidateProfile["wants"]>;
  const logisticsKeys = Object.keys(next.logistics) as Array<keyof MpcCandidateProfile["logistics"]>;
  const wants = { ...next.wants } as Record<string, MpcFact<unknown>>;
  for (const key of wantsKeys) wants[key] = keep(previous.wants[key] as MpcFact<unknown>, next.wants[key] as MpcFact<unknown>);
  const logistics = { ...next.logistics } as Record<string, MpcFact<unknown>>;
  for (const key of logisticsKeys) {
    logistics[key] = keep(previous.logistics[key] as MpcFact<unknown>, next.logistics[key] as MpcFact<unknown>);
  }
  return {
    ...next,
    location: keep(previous.location, next.location),
    specialism: keep(previous.specialism, next.specialism),
    level: keep(previous.level, next.level),
    scope: keep(previous.scope, next.scope),
    years_experience: keep(previous.years_experience, next.years_experience),
    dismissed_in_process: dismissed,
    companies_in_process: withoutDismissed(next.companies_in_process, dismissed),
    wants: wants as MpcCandidateProfile["wants"],
    move: {
      ...next.move,
      push: [...next.move.push, ...previous.move.push.filter((reason) => reason.source === "recruiter")],
      step_down_reason: keep(previous.move.step_down_reason, next.move.step_down_reason),
    },
    logistics: logistics as MpcCandidateProfile["logistics"],
    match_priority: previous.match_priority.length ? previous.match_priority : next.match_priority,
    // Recruiter's choice; a rebuild never turns signals on or off.
    signal_settings: previous.signal_settings,
  };
}

/**
 * A freshly built profile, ready to store over `profileJson`. With a stored profile, the
 * recruiter's facts and signal switches carry over. Without one (a brand-new candidate), every
 * signal starts on, unless the switches were already set while the candidate waited for review.
 * They're stored at the top of `profile_json` then, since there's no profile to hold them yet.
 */
export function mergeBuiltMpcCandidateProfile(profileJson: unknown, built: MpcCandidateProfile): MpcCandidateProfile {
  const previous = readStoredMpcCandidateProfile(profileJson);
  if (previous) return carryRecruiterFacts(previous, built);
  const held = asRecord(profileJson).signal_settings;
  const signal_settings =
    held && typeof held === "object" && !Array.isArray(held)
      ? normalizeMpcSignalSettings(held)
      : { ...MPC_SIGNAL_SETTINGS_ON };
  return { ...built, signal_settings };
}

// ── Display helpers ─────────────────────────────────────────────────────

export function mpcCurrencySymbol(currency: string): string {
  if (currency === "GBP") return "£";
  if (currency === "EUR") return "€";
  if (currency === "USD") return "$";
  if (currency === "CAD") return "CA$";
  if (currency === "AUD") return "A$";
  return "";
}

/** Full amounts ("$150,000"), never "k" shorthand, so what's shown is exactly what was entered. */
export function formatMpcMoney(value: MpcMoney | null): string {
  if (!value) return "";
  const symbol = mpcCurrencySymbol(value.currency);
  const amount = Math.round(value.amount).toLocaleString("en-US");
  const prefix = symbol ? `${symbol}${amount}` : `${amount} ${value.currency}`;
  return value.period === "year" ? prefix : `${prefix}/${value.period}`;
}

/** Recruiter shorthand for one role: "Founding · Seed · Health tech · 11–50 · Led 6". */
const FUNDING_ROUND_STAGES = new Set<MpcStage>(["pre_seed", "seed", "series_a", "series_b", "series_c_plus"]);

/** "Series B stage" for funding rounds, "Public company", otherwise the stage's own label. */
function experienceStageTag(stage: MpcStage): string {
  if (FUNDING_ROUND_STAGES.has(stage)) return `${MPC_STAGE_LABELS[stage]} stage`;
  if (stage === "public") return "Public company";
  return MPC_STAGE_LABELS[stage];
}

/**
 * What the company was like while they were there, in words that read on their own:
 * "Seed stage", "Health tech", "11–50 employees", "Led 4", "Built from scratch".
 */
export function experienceTags(row: MpcExperience): string[] {
  const tags: string[] = [];
  if (row.founding) tags.push("Founding team");
  else if (row.first_hire) tags.push("First hire");
  if (row.stage.value) tags.push(experienceStageTag(row.stage.value));
  if (row.industry) tags.push(row.industry);
  if (row.company_size) tags.push(`${row.company_size.replace("-", "–")} employees`);
  if (row.team_size) tags.push(`Led ${row.team_size}`);
  else if (row.scope === "player_coach") tags.push("Player-coach");
  if (row.build_phase === "zero_to_one") tags.push("Built from scratch");
  else if (row.build_phase === "scale") tags.push("Scaling");
  return tags;
}

/**
 * Lowercases a plain leading word ("Blockchain / Web3" → "blockchain / Web3"); words with
 * capitals inside ("AI", "B2B", "AdTech", "SaaS") keep their spelling.
 */
function midSentence(text: string): string {
  const t = text.trim();
  if (!t) return t;
  const word = t.split(/[\s/,-]+/)[0] || "";
  const plain = /^[A-Z][a-z]+$/.test(word);
  return plain ? t.charAt(0).toLowerCase() + t.slice(1) : t;
}

function stagePhrase(stage: MpcStage): string {
  if (stage === "public") return "public";
  if (stage === "late_private") return "late-stage private";
  if (stage === "large_private") return "large private";
  if (stage === "bootstrapped") return "bootstrapped";
  return MPC_STAGE_LABELS[stage] || "";
}

/**
 * One plain sentence about a past job: what the company was like then and what they did there.
 * "A Series B blockchain / Web3 company with 51–200 employees. Managed people while doing the
 * work themselves. Joined while it was scaling."
 */
export function experienceSummary(row: MpcExperience): string {
  const parts: string[] = [];
  const stage = row.stage.value ? stagePhrase(row.stage.value) : "";
  const kind =
    row.stage.value === "nonprofit" ? "nonprofit" : row.stage.value === "agency" ? "agency" : row.stage.value === "public_sector" ? "public sector organization" : "company";
  const describe = [kind === "company" ? stage : "", row.industry ? midSentence(row.industry) : ""].filter(Boolean).join(" ");
  const size = row.company_size ? ` with ${row.company_size.replace("-", "–")} employees` : "";
  if (describe || size) {
    const phrase = `${describe ? `${describe} ` : ""}${kind}${size}`;
    parts.push(`${/^[aeiou]/i.test(phrase) ? "An" : "A"} ${phrase}.`);
  }
  if (row.founding) parts.push("On the founding team.");
  else if (row.first_hire) parts.push("The first hire in their function.");
  if (row.team_size) parts.push(`Led a team of ${row.team_size}.`);
  else if (row.scope === "player_coach") parts.push("Managed people while doing the work themselves.");
  else if (row.scope === "manager") parts.push("Managed a team.");
  if (row.build_phase === "zero_to_one") parts.push("Built it from scratch.");
  else if (row.build_phase === "scale") parts.push("Joined while it was scaling.");
  return parts.join(" ");
}

const MONTH_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2024-12" → "Dec 2024"; anything else (e.g. "2021") passes through. */
function formatResumeMonth(value: string): string {
  const match = /^(\d{4})-(\d{1,2})$/.exec(value.trim());
  if (!match) return value;
  const month = MONTH_ABBR[Number(match[2]) - 1];
  return month ? `${month} ${match[1]}` : value;
}

export function formatExperienceDates(row: MpcExperience): string {
  const end = row.current ? "Present" : row.end;
  return [row.start, end]
    .filter(Boolean)
    .map((value) => formatResumeMonth(value))
    .join(" – ");
}

// ── List facets and filters ─────────────────────────────────────────────

export type MpcCandidateFacets = {
  specialism: string;
  level: MpcLevel | "";
  /** Role families of the roles they're targeting, primary first (same taxonomy as jobs). */
  role_families: RoleFamily[];
  location: string;
  stages: MpcStage[];
  work_model: MpcWorkModel[];
  industries: string[];
  company_sizes: string[];
  open_questions: number;
};

export function mpcCandidateFacets(
  profile: MpcCandidateProfile | null,
  roleFamilies: RoleFamily[] = []
): MpcCandidateFacets {
  if (!profile) {
    return {
      specialism: "",
      level: "",
      role_families: roleFamilies,
      location: "",
      stages: [],
      work_model: [],
      industries: [],
      company_sizes: [],
      open_questions: 0,
    };
  }
  return {
    specialism: profile.specialism.value || "",
    level: profile.level.value || "",
    role_families: roleFamilies,
    location: profile.location.value || "",
    stages: profile.wants.stages.value || [],
    work_model: profile.wants.work_model.value || [],
    industries: profile.wants.industries.value || [],
    company_sizes: profile.wants.company_sizes.value || [],
    open_questions: openMpcQuestions(profile).length,
  };
}

/** People-shaped names ("Backend Engineer") for the families recruiters place most. */
const ROLE_FAMILY_PERSON_LABELS: Record<string, string> = {
  software_general: "Software Engineer",
  software_backend: "Backend Engineer",
  software_frontend: "Frontend Engineer",
  software_mobile: "Mobile Engineer",
  software_embedded: "Embedded Engineer",
  qa_test_engineering: "QA / Test Engineer",
  devops_sre: "DevOps / SRE",
  platform_infrastructure: "Platform / Infra Engineer",
  security_engineering: "Security Engineer",
  data_science: "Data Scientist",
  ml_engineering: "ML Engineer",
  data_engineering: "Data Engineer",
  data_analytics: "Data Analyst",
  product_management: "Product Manager",
  design_ux: "Product Designer",
  technical_program_mgmt: "Technical Program Manager",
  project_program_mgmt: "Program / Project Manager",
  sales_ae: "Account Executive",
  sales_development: "SDR / BDR",
  account_management: "Account Manager",
  customer_success: "Customer Success",
  sales_engineering: "Sales Engineer",
  solutions_architecture: "Solutions Architect",
};

export function mpcRoleFamilyLabel(family: string): string {
  return ROLE_FAMILY_PERSON_LABELS[family] || roleFamilyDisplayLabel(family);
}

/** Shorthand recruiters type into search. */
const ROLE_FAMILY_SEARCH_ALIASES: Record<string, string> = {
  software_general: "swe",
  software_backend: "swe",
  software_frontend: "swe",
  software_mobile: "swe",
  technical_program_mgmt: "tpm",
  product_management: "pm",
  sales_ae: "ae",
  sales_development: "sdr bdr",
  customer_success: "csm",
  devops_sre: "sre",
};

export type MpcMatchingStatusFilter =
  | ""
  | "needs_info"
  | "needs_check_in"
  | "active"
  | "paused"
  | "none"
  | "not_looking";

export type MpcCandidateFilters = {
  query: string;
  /** `desk:<cluster id>` or `family:<role family>`. */
  role: string;
  level: MpcLevel | "";
  location: string;
  status: MpcMatchingStatusFilter;
  stage: MpcStage | "";
  industry: string;
  company_size: string;
  work_model: MpcWorkModel | "";
};

export const EMPTY_MPC_CANDIDATE_FILTERS: MpcCandidateFilters = {
  query: "",
  role: "",
  level: "",
  location: "",
  status: "",
  stage: "",
  industry: "",
  company_size: "",
  work_model: "",
};

const MPC_FILTER_FIELDS = [
  "role",
  "level",
  "location",
  "status",
  "stage",
  "industry",
  "company_size",
  "work_model",
] as const;

/** How many dropdown filters are on, not counting the search box. */
export function mpcActiveFilterCount(filters: MpcCandidateFilters): number {
  return MPC_FILTER_FIELDS.reduce((count, field) => count + (filters[field] ? 1 : 0), 0);
}

type FilterableCandidate = {
  full_name: string;
  title: string;
  location_text: string;
  matching_status: "active" | "paused" | "none";
  facets: MpcCandidateFacets;
  /** Candidate status; missing means looking. */
  status?: string;
  freshness?: { stale: boolean };
};

function deskIdForFamily(family: string): string {
  return deskClusterForRoleFamily(family)?.id || "other";
}

function matchesRoleFilter(families: RoleFamily[], role: string): boolean {
  if (!role) return true;
  const [kind, value] = role.split(":");
  if (kind === "family") return families.includes(value as RoleFamily);
  if (kind === "desk") return families.some((family) => deskIdForFamily(family) === value);
  return true;
}

const candidateLocation = (row: FilterableCandidate) => (row.facets.location || row.location_text).trim();

export function filterMpcCandidates<T extends FilterableCandidate>(rows: T[], filters: MpcCandidateFilters): T[] {
  const query = filters.query.trim().toLowerCase();
  return rows.filter((row) => {
    if (query) {
      const haystack = [
        row.full_name,
        row.title,
        row.location_text,
        row.facets.specialism,
        ...row.facets.industries,
        ...row.facets.role_families.map(mpcRoleFamilyLabel),
        ...row.facets.role_families.map((family) => ROLE_FAMILY_SEARCH_ALIASES[family] || ""),
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    if (!matchesRoleFilter(row.facets.role_families, filters.role)) return false;
    if (filters.level && row.facets.level !== filters.level) return false;
    if (filters.location && candidateLocation(row).toLowerCase() !== filters.location.toLowerCase()) return false;
    if (filters.stage && !row.facets.stages.includes(filters.stage)) return false;
    if (filters.industry) {
      const needle = filters.industry.toLowerCase();
      if (!row.facets.industries.some((value) => value.toLowerCase() === needle)) return false;
    }
    if (filters.company_size && !row.facets.company_sizes.includes(filters.company_size)) return false;
    if (filters.work_model && !row.facets.work_model.includes(filters.work_model)) return false;
    const looking = (row.status ?? "active") === "active";
    switch (filters.status) {
      case "":
        return true;
      case "needs_info":
        return Boolean(row.facets.open_questions);
      case "needs_check_in":
        return looking && Boolean(row.freshness?.stale);
      case "not_looking":
        return !looking;
      default:
        return looking && row.matching_status === filters.status;
    }
  });
}

export type MpcFilterOption = { value: string; label: string; depth?: 0 | 1 };

/** Desks (and the families under them) that at least one candidate is targeting, in desk order. */
export function mpcRoleFilterOptions(rows: FilterableCandidate[]): MpcFilterOption[] {
  const present = new Set(rows.flatMap((row) => row.facets.role_families));
  const out: MpcFilterOption[] = [{ value: "", label: "All roles" }];
  for (const desk of ROLE_FAMILY_DESK_CLUSTERS) {
    const families = (desk.families as readonly string[]).filter((family) => present.has(family as RoleFamily));
    if (!families.length) continue;
    out.push({ value: `desk:${desk.id}`, label: desk.label, depth: 0 });
    if (families.length > 1 || mpcRoleFamilyLabel(families[0]) !== desk.label) {
      for (const family of families) out.push({ value: `family:${family}`, label: mpcRoleFamilyLabel(family), depth: 1 });
    }
  }
  const other = [...present].filter((family) => deskIdForFamily(family) === "other");
  for (const family of other) out.push({ value: `family:${family}`, label: mpcRoleFamilyLabel(family), depth: 0 });
  return out;
}

export function mpcLocationFilterOptions(rows: FilterableCandidate[]): MpcFilterOption[] {
  const seen = new Map<string, string>();
  for (const row of rows) {
    const location = candidateLocation(row);
    if (location && !seen.has(location.toLowerCase())) seen.set(location.toLowerCase(), location);
  }
  return [
    { value: "", label: "All locations" },
    ...[...seen.values()].sort((a, b) => a.localeCompare(b)).map((value) => ({ value, label: value })),
  ];
}

export function mpcStageFilterOptions(rows: FilterableCandidate[]): MpcFilterOption[] {
  const present = new Set(rows.flatMap((row) => row.facets.stages));
  return [
    { value: "", label: "All stages" },
    ...MPC_STAGES.filter((stage) => present.has(stage)).map((value) => ({ value, label: MPC_STAGE_LABELS[value] })),
  ];
}

export function mpcIndustryFilterOptions(rows: FilterableCandidate[]): MpcFilterOption[] {
  const seen = new Map<string, string>();
  for (const row of rows) {
    for (const industry of row.facets.industries) {
      const key = industry.toLowerCase();
      if (industry && !seen.has(key)) seen.set(key, industry);
    }
  }
  return [
    { value: "", label: "All industries" },
    ...[...seen.values()].sort((a, b) => a.localeCompare(b)).map((value) => ({ value, label: value })),
  ];
}

export function mpcCompanySizeFilterOptions(rows: FilterableCandidate[]): MpcFilterOption[] {
  const present = new Set(rows.flatMap((row) => row.facets.company_sizes));
  return [
    { value: "", label: "All sizes" },
    ...COMPANY_SIZE_OPTIONS.filter((option) => present.has(option.value)).map((option) => ({
      value: option.value,
      label: companySizeLabel(option.value),
    })),
    ...[...present]
      .filter((value) => !COMPANY_SIZE_OPTIONS.some((option) => option.value === value))
      .sort((a, b) => a.localeCompare(b))
      .map((value) => ({ value, label: value })),
  ];
}

export function mpcWorkModelFilterOptions(rows: FilterableCandidate[]): MpcFilterOption[] {
  const present = new Set(rows.flatMap((row) => row.facets.work_model));
  return [
    { value: "", label: "Any work model" },
    ...MPC_WORK_MODELS.filter((model) => present.has(model)).map((value) => ({
      value,
      label: MPC_WORK_MODEL_LABELS[value],
    })),
  ];
}
