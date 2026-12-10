/**
 * A person's work history, read from a full LinkedIn profile (Unipile's
 * experience section, or HarvestAPI's profile JSON), normalized to one shape
 * with dates, plus the facts RecruiterBrain uses to pick a play: how long they've been
 * in their current role, how long they usually stay, how often they move.
 *
 * Pure: no database, no network. Field shapes are read defensively because
 * neither provider documents them strictly.
 */
import type { UnipileUserProfile } from "@/lib/unipile/types";
import { linkedinCompanyKey } from "@/lib/companies/experience";

export type Position = {
  title: string | null;
  company: string | null;
  /** Company page slug or numeric id, lowercase, when known. */
  companyKey: string | null;
  /** "YYYY-MM", or "YYYY" when only the year is known. */
  start: string | null;
  end: string | null;
  current: boolean;
  location: string | null;
  description: string | null;
};

export type ProfileSnapshot = {
  headline: string | null;
  location: string | null;
  about: string | null;
  positions: Position[];
};

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MAX_POSITIONS = 25;
const MAX_DESCRIPTION = 400;

const text = (v: unknown, max = 300): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

function monthOf(v: unknown): number | null {
  if (typeof v === "number" && v >= 1 && v <= 12) return Math.trunc(v);
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (/^\d{1,2}$/.test(s)) {
      const n = Number(s);
      return n >= 1 && n <= 12 ? n : null;
    }
    const i = MONTHS.indexOf(s.slice(0, 3));
    return i >= 0 ? i + 1 : null;
  }
  return null;
}

function yearOf(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d{4}$/.test(v.trim()) ? Number(v.trim()) : NaN;
  return Number.isFinite(n) && n >= 1950 && n <= 2100 ? Math.trunc(n) : null;
}

const fmt = (y: number, m: number | null) => (m ? `${y}-${String(m).padStart(2, "0")}` : String(y));

/**
 * "2023-05", "2023-05-01", "2023", {year: 2023, month: 5}, {year: 2023, month: "May"},
 * {text: "May 2023"}, "May 2023" -> "2023-05" / "2023". Null when unknown or "Present".
 */
export function parseDate(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") {
    const s = v.trim();
    let m = s.match(/^(\d{4})(?:-(\d{1,2}))?/);
    if (m) return fmt(Number(m[1]), m[2] ? monthOf(m[2]) : null);
    // Unipile: "10/01/2026" (month/day/year), or "10/2026".
    m = s.match(/^(\d{1,2})\/(?:\d{1,2}\/)?(\d{4})$/);
    if (m) return fmt(Number(m[2]), monthOf(m[1]));
    m = s.match(/^([A-Za-z]{3,9})\.?\s+(\d{4})$/);
    if (m && monthOf(m[1])) return fmt(Number(m[2]), monthOf(m[1]));
    return null;
  }
  if (typeof v === "object") {
    const o = v as { year?: unknown; month?: unknown; text?: unknown };
    const y = yearOf(o.year);
    if (y) return fmt(y, monthOf(o.month));
    return parseDate(o.text);
  }
  return null;
}

function isPresent(v: unknown): boolean {
  if (v === null || v === undefined || v === "") return true;
  if (typeof v === "string") return /^(present|now|current)$/i.test(v.trim());
  if (typeof v === "object") {
    const o = v as { year?: unknown; text?: unknown };
    if (yearOf(o.year)) return false;
    return o.text === undefined || o.text === null || (typeof o.text === "string" && /^(present|now|current|)$/i.test(o.text.trim()));
  }
  return false;
}

function sortPositions(list: Position[]): Position[] {
  // Current first, then most recent start. LinkedIn's own order breaks ties.
  return list
    .map((p, i) => ({ p, i }))
    .sort((a, b) => Number(b.p.current) - Number(a.p.current) || (b.p.start ?? "").localeCompare(a.p.start ?? "") || a.i - b.i)
    .map((x) => x.p)
    .slice(0, MAX_POSITIONS);
}

/** Positions from a Unipile profile read with the linkedin_experience section. */
export function positionsFromUnipile(profile: Pick<UnipileUserProfile, "specifics"> | null | undefined): Position[] {
  const list = profile?.specifics?.experience;
  if (!Array.isArray(list)) return [];
  const out: Position[] = [];
  for (const e of list) {
    if (!e || typeof e !== "object") continue;
    const c = (e.company ?? {}) as Record<string, unknown>;
    const company = text(c.name);
    const title = text(e.job_title);
    if (!company && !title) continue;
    const slug = text(c.public_identifier)?.toLowerCase() ?? null;
    const id = typeof c.id === "number" ? String(c.id) : text(c.id);
    out.push({
      title,
      company,
      companyKey: slug ?? linkedinCompanyKey(text(c.profile_url)) ?? id,
      start: parseDate(e.started_on),
      end: isPresent(e.ended_on) ? null : parseDate(e.ended_on),
      current: isPresent(e.ended_on),
      location: text(e.location),
      description: text((e as Record<string, unknown>).description, MAX_DESCRIPTION),
    });
  }
  return sortPositions(out);
}

export function snapshotFromUnipile(profile: UnipileUserProfile): ProfileSnapshot {
  const specifics = (profile.specifics ?? {}) as Record<string, unknown>;
  return {
    headline: text(profile.description),
    location: text(specifics.location),
    about: text(specifics.summary ?? specifics.about, 1500),
    positions: positionsFromUnipile(profile),
  };
}

/** HarvestAPI GET /linkedin/profile `element`. */
export function snapshotFromHarvest(element: unknown): ProfileSnapshot {
  const el = (element && typeof element === "object" ? element : {}) as Record<string, unknown>;
  const loc = el.location as Record<string, unknown> | string | null | undefined;
  const out: Position[] = [];
  for (const e of Array.isArray(el.experience) ? el.experience : []) {
    if (!e || typeof e !== "object") continue;
    const x = e as Record<string, unknown>;
    const company = text(x.companyName);
    const title = text(x.position ?? x.title);
    if (!company && !title) continue;
    const end = x.endDate;
    out.push({
      title,
      company,
      companyKey: text(x.companyUniversalName)?.toLowerCase() ?? linkedinCompanyKey(text(x.companyLink ?? x.companyLinkedinUrl)) ?? text(x.companyId),
      start: parseDate(x.startDate),
      end: isPresent(end) ? null : parseDate(end),
      current: isPresent(end),
      location: text(x.location),
      description: text(x.description, MAX_DESCRIPTION),
    });
  }
  return {
    headline: text(el.headline),
    location: typeof loc === "string" ? text(loc) : text(loc?.linkedinText),
    about: text(el.about ?? el.summary, 1500),
    positions: sortPositions(out),
  };
}

// ------------------------------------------------------------------------------ facts

/** Months from "YYYY-MM" (or "YYYY") to `to` ("YYYY-MM-DD" or Date). */
export function monthsSince(start: string | null, to: Date): number | null {
  if (!start) return null;
  const m = start.match(/^(\d{4})(?:-(\d{2}))?$/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = m[2] ? Number(m[2]) : 7; // year only: assume mid-year
  const months = (to.getUTCFullYear() - y) * 12 + (to.getUTCMonth() + 1 - mo);
  return Math.max(0, months);
}

function monthsBetween(start: string | null, end: string | null): number | null {
  if (!start || !end) return null;
  const e = end.match(/^(\d{4})(?:-(\d{2}))?$/);
  if (!e) return null;
  return monthsSince(start, new Date(Date.UTC(Number(e[1]), (e[2] ? Number(e[2]) : 7) - 1, 1)));
}

export type ProfileFacts = {
  current: Position | null;
  /** Null when the current role has no start date. */
  monthsInRole: number | null;
  /** When they joined their current employer: promotions and new titles there don't reset it. */
  companySince: string | null;
  /** Months at the current employer (null without a start date). What timing is judged on. */
  monthsAtCompany: number | null;
  /** Roles held at the current employer, the current one included. */
  rolesAtCompany: number;
  /** Earlier roles, newest first, with how long each lasted. */
  previous: (Position & { months: number | null })[];
  /** Average time per employer (consecutive roles at one company count as one stay) over finished stays that started in the last 12 years (needs 2+). */
  avgTenureMonths: number | null;
  /** Roles started in the last 5 years (job changes, including the current one). */
  movesLast5y: number;
};

export function profileFacts(positions: Position[], today: Date): ProfileFacts {
  const current = positions.find((p) => p.current && (p.company || p.title)) ?? null;
  const previous = positions.filter((p) => p !== current && !p.current).map((p) => ({ ...p, months: monthsBetween(p.start, p.end) }));
  const { since: companySince, roles: rolesAtCompany, earlier } = currentStay(current, positions);
  const stays = employerStays(previous.filter((p) => !earlier.includes(p)));
  const recent = stays.filter((s) => s.months !== null && (monthsSince(s.start, today) ?? 999) <= 144);
  const avg = recent.length >= 2 ? Math.round(recent.reduce((s, p) => s + (p.months ?? 0), 0) / recent.length) : null;
  // A company counts once: promotions inside one employer aren't moves.
  const starts = new Map<string, number>();
  for (const p of positions) {
    const age = monthsSince(p.start, today);
    if (age === null || age > 60) continue;
    const key = (p.companyKey ?? p.company ?? p.title ?? "").toLowerCase();
    if (key && !starts.has(key)) starts.set(key, age);
  }
  return {
    current,
    monthsInRole: current ? monthsSince(current.start, today) : null,
    companySince,
    monthsAtCompany: monthsSince(companySince, today),
    rolesAtCompany,
    previous,
    avgTenureMonths: avg,
    movesLast5y: starts.size,
  };
}

/** Roles next to each other count as one stay when there's at most this gap between them. */
const SAME_STAY_GAP_MONTHS = 3;
const sameEmployer = (a: Position, b: Position) => !!employerKey(a) && employerKey(a) === employerKey(b);
const adjoins = (later: Pick<Position, "start">, earlier: Pick<Position, "end">) => {
  const gap = earlier.end && later.start ? monthsBetween(earlier.end, later.start) : 0;
  return gap === null || gap <= SAME_STAY_GAP_MONTHS;
};

/** Their current stay: the current role plus the roles right before it at the same employer. */
function currentStay(current: Position | null, positions: Position[]) {
  if (!current) return { since: null, roles: 0, earlier: [] as Position[] };
  const earlier: Position[] = [];
  let first: Position = current;
  for (const p of positions) {
    if (p === current || p.current || !sameEmployer(p, current)) continue;
    if (!p.start || (first.start && p.start > first.start)) continue;
    if (!adjoins(first, p)) break;
    earlier.push(p);
    first = p;
  }
  return { since: first.start ?? current.start, roles: 1 + earlier.length, earlier };
}

/** Finished roles (newest first) merged into stays per employer. */
function employerStays(previous: (Position & { months: number | null })[]): { start: string | null; months: number | null }[] {
  const stays: { key: string | null; start: string | null; end: string | null; months: number | null; last: Position }[] = [];
  for (const p of previous) {
    const s = stays[stays.length - 1];
    if (s && s.key && s.key === employerKey(p) && adjoins(s.last, p)) {
      s.start = p.start ?? s.start;
      s.months = monthsBetween(s.start, s.end);
      s.last = p;
    } else stays.push({ key: employerKey(p), start: p.start, end: p.end, months: p.months, last: p });
  }
  return stays;
}

export type TenureBucket = "under_6m" | "6_18m" | "18_36m" | "over_36m" | "unknown";
export type Seniority = "junior" | "mid" | "senior" | "lead" | "manager" | "exec" | "unknown";
export type Segment = { tenure: TenureBucket; seniority: Seniority };

export function tenureBucket(months: number | null): TenureBucket {
  if (months === null) return "unknown";
  if (months < 6) return "under_6m";
  if (months < 18) return "6_18m";
  if (months < 36) return "18_36m";
  return "over_36m";
}

export function seniorityOf(title: string | null | undefined): Seniority {
  // "Member of Technical Staff" is a generic title (OpenAI, Anthropic, labs), not staff level.
  const t = ` ${(title ?? "").toLowerCase().replace(/\bmember of (the )?technical staff\b/g, "mts")} `;
  if (!t.trim()) return "unknown";
  if (/\b(founder|co-founder|ceo|cto|cfo|coo|cpo|chief|president|vp|vice president|svp|evp|partner)\b/.test(t)) return "exec";
  if (/\b(director|head of|manager|mgr)\b/.test(t)) return "manager";
  if (/\b(staff|principal|distinguished|architect|lead|tech lead)\b/.test(t)) return "lead";
  if (/\b(senior|sr\.?|sr|iii|iv)\b/.test(t)) return "senior";
  if (/\b(intern|junior|jr\.?|graduate|new grad|associate|entry|apprentice|i)\b/.test(t)) return "junior";
  return "mid";
}

export const TENURE_LABEL: Record<TenureBucket, string> = {
  under_6m: "under 6 months in role",
  "6_18m": "6 to 18 months in role",
  "18_36m": "18 to 36 months in role",
  over_36m: "3+ years in role",
  unknown: "time in role unknown",
};

/** Normalized current employer, for spotting a job change between two reads. */
export function employerKey(p: Position | null | undefined): string | null {
  if (!p) return null;
  const k = (p.companyKey ?? p.company ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
  return k || null;
}

/**
 * The next work anniversary of `start` on or after `today`, and how many years
 * it marks. Null without a start month.
 */
export function nextAnniversary(start: string | null, today: Date): { on: string; years: number; inDays: number } | null {
  const m = start?.match(/^(\d{4})-(\d{2})$/);
  if (!m) return null;
  const y0 = Number(m[1]);
  const mo = Number(m[2]) - 1;
  let y = today.getUTCFullYear();
  let d = new Date(Date.UTC(y, mo, 1));
  const t0 = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  if (d.getTime() < t0) d = new Date(Date.UTC(++y, mo, 1));
  const years = y - y0;
  if (years < 1) return null;
  return { on: d.toISOString().slice(0, 10), years, inDays: Math.round((d.getTime() - t0) / 86400_000) };
}
