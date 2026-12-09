import "server-only";
/**
 * Open roles at a prospect's company, from Wilbur's job warehouse
 * (handy_jobs, matched by the company's website domain). The AI weighs them:
 * a company hiring hard is growing; one hiring for the person's own job may be
 * backfilling. Wilbur's coverage is partial, so no roles on record is unknown,
 * never "not hiring". Off without Wilbur configured or a known domain.
 */
import { wilburClient } from "@/lib/companies/sync";
import { summarizeRoles, type JobRow, type OpenRoles } from "./open-roles-summary";

export const MAX_ROLES_READ = 300;

export async function openRolesAt(domain: string | null | undefined, today: Date): Promise<OpenRoles | null> {
  const w = domain ? wilburClient() : null;
  if (!w || !domain) return null;
  const { data, error } = await w
    .from("handy_jobs")
    .select("title, location, is_remote, role_family, department, date_posted, first_seen_at, is_staffing")
    .eq("company_domain", domain)
    .eq("is_active", true)
    .order("date_posted", { ascending: false, nullsFirst: false })
    .limit(MAX_ROLES_READ);
  if (error) throw new Error(`handy_jobs read: ${error.message}`);
  return summarizeRoles(domain, (data ?? []) as JobRow[], today, MAX_ROLES_READ);
}
