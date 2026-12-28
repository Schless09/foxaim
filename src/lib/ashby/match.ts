/** Matching Ashby candidate search results to a person (pure, tested). */

export type AshbyIdentity = { name: string; email: string | null; linkedInUrl: string | null };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Row = Record<string, unknown>;

export function normalizeLinkedIn(value: string | null | undefined): string {
  if (!value?.trim()) return "";
  return value
    .trim()
    .replace(/^https?:\/\/(?:[a-z]{2,3}\.)?(?:www\.)?/i, "")
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

export function linkedInOf(row: Row): string | null {
  for (const k of ["linkedInUrl", "linkedinUrl", "linkedin_url"]) if (typeof row[k] === "string" && (row[k] as string).trim()) return row[k] as string;
  for (const l of Array.isArray(row.socialLinks) ? row.socialLinks : []) {
    const r = (l ?? {}) as Row;
    const url = typeof r.url === "string" ? r.url : typeof r.value === "string" ? r.value : "";
    if (/linkedin\.com\/in\//i.test(url)) return url;
  }
  return null;
}

function emailsOf(row: Row): string[] {
  const list = [row.email, row.primaryEmailAddress, ...(Array.isArray(row.emailAddresses) ? row.emailAddresses : [])];
  return list.map((v) => (typeof v === "object" && v ? (v as Row).value : v)).map((v) => String(v ?? "").trim().toLowerCase()).filter(Boolean);
}

/** The candidate that is this person: same email, else same LinkedIn, else the only exact name match. */
export function candidateIdFromResults(results: unknown, who: AshbyIdentity): string | null {
  const rows = (Array.isArray(results) ? results : []).filter((r): r is Row => !!r && typeof r === "object" && typeof (r as Row).id === "string" && UUID_RE.test((r as Row).id as string));
  if (who.email) {
    const e = who.email.trim().toLowerCase();
    const hit = rows.find((r) => emailsOf(r).includes(e));
    if (hit) return hit.id as string;
  }
  const li = normalizeLinkedIn(who.linkedInUrl);
  if (li) {
    const hit = rows.find((r) => normalizeLinkedIn(linkedInOf(r)) === li);
    if (hit) return hit.id as string;
  }
  if (who.email) return null; // searched by email: a different address is a different person
  const name = who.name.trim().toLowerCase();
  const named = rows.filter((r) => String(r.name ?? "").trim().toLowerCase() === name);
  return named.length === 1 ? (named[0].id as string) : null;
}
