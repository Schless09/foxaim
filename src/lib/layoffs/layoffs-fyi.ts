/**
 * Layoffs.fyi: crowdsourced tech layoffs from news and company posts, faster
 * than WARN notices and including startups below the WARN threshold.
 *
 * There is no documented API: the site's own pages read JSON from the server
 * below (/api/year/{year}, /api/company/{slug}, /api/companies-list). It can
 * change without notice, so every reader here fails soft: a broken source
 * shows up in the cron result and logs, and WARN data still comes in.
 * Location is not a field: Bay Area comes from the company's short
 * description, or later from the matched company's HQ (match_layoff_events).
 */
import { companyKey, cleanCompanyName, headcount, mentionsBayArea } from "./normalize";
import type { LayoffEventInput } from "./types";

export const LAYOFFS_FYI_API = "https://layoffs-fyi.onrender.com";
const TIMEOUT_MS = 60_000; // a free-tier server that can take a while to wake

type YearEvent = { company?: string; slug?: string; date?: string; count?: number | null; percent?: number | null; source?: string | null };
type CompanyEvent = { date?: string; count?: number | null; percent?: number | null; industry?: string | null; source?: string | null; country?: string | null };
export type FyiCompany = { company?: string; slug?: string; events?: CompanyEvent[]; wiki?: { extract?: string | null } | null };
export type FyiListed = { name?: string; slug?: string; industry?: string | null };

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(`${LAYOFFS_FYI_API}${path}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`layoffs.fyi ${path}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

const isDate = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}/.test(s);
const share = (v: unknown) => (typeof v === "number" && v > 0 && v <= 1 ? v : null);
const url = (v: unknown) => (typeof v === "string" && /^https?:\/\//.test(v) ? v : null);

/** One year's events. Pure mapping of /api/year/{year}. Bay Area and industry are filled in by enrichFyiEvent. */
export function mapFyiYear(data: { layoffEvents?: YearEvent[] }): LayoffEventInput[] {
  const out: LayoffEventInput[] = [];
  for (const e of data.layoffEvents ?? []) {
    if (!e.company || !e.slug || !isDate(e.date)) continue;
    const key = companyKey(e.company);
    if (!key) continue;
    out.push({
      source: "layoffs_fyi",
      source_key: `${e.slug}|${e.date.slice(0, 10)}`,
      company: cleanCompanyName(e.company),
      company_raw: e.company,
      company_key: key,
      announced_on: e.date.slice(0, 10),
      effective_on: null,
      employees: headcount(e.count),
      percent: share(e.percent),
      kind: share(e.percent) === 1 ? "closure" : "layoff",
      county: null,
      address: null,
      industry: null,
      country: null,
      bay_area: null,
      tech: true,
      source_url: url(e.source),
      about: null,
    });
  }
  return out;
}

/** Industry, country and Bay Area for one event, from its company's page. Pure. */
export function enrichFyiEvent(e: LayoffEventInput, company: FyiCompany): Pick<LayoffEventInput, "industry" | "country" | "bay_area" | "about"> {
  const events = company.events ?? [];
  const same = events.find((x) => x.date?.slice(0, 10) === e.announced_on) ?? events[0];
  const about = company.wiki?.extract?.trim() || null;
  return {
    industry: same?.industry?.trim() || null,
    country: same?.country?.trim() || null,
    // Only a positive mention counts; a blurb that names no place leaves it to the company match.
    bay_area: mentionsBayArea(about) ? true : null,
    about: about ? about.slice(0, 1000) : null,
  };
}

export async function fetchFyiYear(year: number): Promise<LayoffEventInput[]> {
  return mapFyiYear(await getJson<{ layoffEvents?: YearEvent[] }>(`/api/year/${year}`));
}

export async function fetchFyiCompany(slug: string): Promise<FyiCompany> {
  return getJson<FyiCompany>(`/api/company/${encodeURIComponent(slug)}`);
}

/** Every company layoffs.fyi tracks (about 3,000 tech companies), as company keys. */
export async function fetchFyiCompanyKeys(): Promise<Set<string>> {
  const data = await getJson<FyiListed[] | { companies?: FyiListed[] }>("/api/companies-list");
  const list = Array.isArray(data) ? data : (data.companies ?? []);
  return new Set(list.map((c) => companyKey(c.name)).filter((k): k is string => !!k));
}

/** The slug of a layoffs.fyi event, from its source_key. */
export const fyiSlug = (sourceKey: string) => sourceKey.split("|")[0];
