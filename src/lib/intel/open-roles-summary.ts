/** Open roles at a company (lib/intel/open-roles), summarized for the AI. Pure, client-safe. */

export type JobRow = {
  title: string | null;
  location: string | null;
  is_remote: boolean | null;
  role_family: string | null;
  department: string | null;
  date_posted: string | null;
  first_seen_at: string | null;
  is_staffing?: boolean | null;
};

export type OpenRoles = {
  domain: string;
  /** Active roles on record (capped at the read limit; `capped` says so). */
  total: number;
  capped: boolean;
  /** Posted (or first seen) in the last 30 days. */
  recent30: number;
  /** Role families, most roles first ("software_general": 5). */
  byFamily: { family: string; count: number }[];
  /** Newest first, up to 8. */
  latest: { title: string; location: string | null; posted: string | null; family: string | null }[];
};

const posted = (r: JobRow) => (r.date_posted ?? r.first_seen_at)?.slice(0, 10) ?? null;

export function summarizeRoles(domain: string, rows: JobRow[], today: Date, readLimit: number): OpenRoles {
  const jobs = rows.filter((r) => r.title?.trim() && r.is_staffing !== true);
  const since = new Date(today.getTime() - 30 * 86400_000).toISOString().slice(0, 10);
  const fam = new Map<string, number>();
  for (const r of jobs) {
    const f = r.role_family && r.role_family !== "unknown" ? r.role_family : null;
    if (f) fam.set(f, (fam.get(f) ?? 0) + 1);
  }
  return {
    domain,
    total: jobs.length,
    capped: rows.length >= readLimit,
    recent30: jobs.filter((r) => (posted(r) ?? "") >= since).length,
    byFamily: [...fam].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([family, count]) => ({ family, count })),
    latest: jobs.slice(0, 8).map((r) => ({
      title: r.title!.trim().slice(0, 120),
      location: r.is_remote ? "Remote" : (r.location?.trim().slice(0, 60) ?? null),
      posted: posted(r),
      family: r.role_family && r.role_family !== "unknown" ? r.role_family : null,
    })),
  };
}

/** The roles as prompt text. Null roles (no domain or no warehouse) render nothing. */
export function renderOpenRoles(company: string, roles: OpenRoles | null): string | null {
  if (!roles) return null;
  if (!roles.total) return `Open roles at ${company}: none on record in our job feed (its coverage is partial, so this doesn't mean they aren't hiring).`;
  const lines = [
    `Open roles at ${company} (our job feed, ${roles.domain}): ${roles.total}${roles.capped ? "+" : ""} active, ${roles.recent30} posted in the last 30 days.`,
  ];
  if (roles.byFamily.length) lines.push(`  By area: ${roles.byFamily.map((f) => `${f.family.replace(/_/g, " ")} ${f.count}`).join(", ")}.`);
  lines.push(`  Newest: ${roles.latest.map((r) => `${r.title}${r.location ? ` (${r.location})` : ""}${r.posted ? ` ${r.posted}` : ""}`).join("; ")}.`);
  return lines.join("\n");
}
