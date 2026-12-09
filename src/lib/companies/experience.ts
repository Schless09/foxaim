/**
 * A member's current position from the experience section of a full LinkedIn
 * profile (Unipile v2, `with_sections=linkedin_experience`). More reliable than
 * the headline: it names the actual employer and its LinkedIn company page,
 * which matches market_companies.linkedin_key exactly.
 *
 * Field shapes are read defensively; they have not been checked against a live
 * account yet.
 */
import type { UnipileExperience, UnipileUserProfile } from "@/lib/unipile/types";

export type ProfilePosition = {
  title: string | null;
  companyName: string | null;
  /** Company page slug, lowercase ("stripe"). */
  companyLinkedinKey: string | null;
  /** Numeric company id ("2135371"). */
  companyLinkedinId: string | null;
  companyLinkedinUrl: string | null;
  pastCompanies: string[];
};

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

/** Same rule as the SQL linkedin_company_key(): the segment after /company/, /school/ or /showcase/. */
export function linkedinCompanyKey(url: string | null | undefined): string | null {
  const m = (url ?? "").match(/\/(?:company|school|showcase)\/([^/?#]+)/i);
  return m?.[1] ? m[1].toLowerCase() : null;
}

/** "2023-05", "2023-05-01", "05/01/2023" (Unipile), {year: 2023, month: 5}, {year: 2023} -> sortable number; null when unknown. */
function dateValue(v: unknown): number | null {
  if (typeof v === "string") {
    const us = v.trim().match(/^(\d{1,2})\/(?:\d{1,2}\/)?(\d{4})$/);
    if (us) return Number(us[2]) * 100 + Number(us[1]);
    const m = v.match(/^(\d{4})(?:-(\d{1,2}))?/);
    return m ? Number(m[1]) * 100 + Number(m[2] ?? 0) : null;
  }
  if (v && typeof v === "object") {
    const o = v as { year?: unknown; month?: unknown };
    const y = typeof o.year === "number" ? o.year : typeof o.year === "string" ? Number(o.year) : NaN;
    if (!Number.isFinite(y)) return null;
    const mo = typeof o.month === "number" ? o.month : typeof o.month === "string" ? Number(o.month) : 0;
    return y * 100 + (Number.isFinite(mo) ? mo : 0);
  }
  return null;
}

/** No end date (or an explicit "present") means the position is current. */
function isCurrent(e: UnipileExperience): boolean {
  const end = e.ended_on;
  if (end === null || end === undefined || end === "") return true;
  if (typeof end === "string" && /^(present|now|current)$/i.test(end.trim())) return true;
  return false;
}

/**
 * The most recently started current position (LinkedIn's own order breaks
 * ties), plus up to 5 earlier employers. Null when the section is missing or
 * has no company, so callers keep using the headline.
 */
export function currentPosition(profile: Pick<UnipileUserProfile, "specifics"> | null | undefined): ProfilePosition | null {
  const list = profile?.specifics?.experience;
  if (!Array.isArray(list) || list.length === 0) return null;
  const entries = list.filter((e): e is UnipileExperience => !!e && typeof e === "object");

  const current = entries
    .map((e, i) => ({ e, i, start: dateValue(e.started_on) }))
    .filter((x) => isCurrent(x.e) && (text(x.e.company?.name) || text(x.e.company?.public_identifier) || text(x.e.company?.id)))
    .sort((a, b) => (b.start ?? -1) - (a.start ?? -1) || a.i - b.i)[0]?.e;

  const currentName = text(current?.company?.name);
  const past: string[] = [];
  for (const e of entries) {
    if (e === current || isCurrent(e)) continue;
    const name = text(e.company?.name);
    if (name && name !== currentName && !past.includes(name)) past.push(name);
    if (past.length >= 5) break;
  }

  if (!current) return past.length ? { title: null, companyName: null, companyLinkedinKey: null, companyLinkedinId: null, companyLinkedinUrl: null, pastCompanies: past } : null;

  const c = current.company ?? {};
  const url = text(c.profile_url);
  const slug = text(c.public_identifier)?.toLowerCase() ?? null;
  const urlKey = linkedinCompanyKey(url);
  const id = text(typeof c.id === "number" ? String(c.id) : c.id);
  return {
    title: text(current.job_title),
    companyName: currentName,
    // A numeric "slug" is really the id.
    companyLinkedinKey: slug && !/^\d+$/.test(slug) ? slug : urlKey && !/^\d+$/.test(urlKey) ? urlKey : null,
    companyLinkedinId: id && /^\d+$/.test(id) ? id : slug && /^\d+$/.test(slug) ? slug : urlKey && /^\d+$/.test(urlKey) ? urlKey : null,
    companyLinkedinUrl: url,
    pastCompanies: past,
  };
}
