/**
 * California EDD WARN report: every WARN notice California processed this
 * fiscal year (July to June), published as an XLSX every Tuesday and
 * Thursday. One row per notice and site: county, notice / processed /
 * effective dates, company, layoff or closure, number of employees, address
 * and NAICS industry. Covers sites with 75+ employees; remote workers and
 * small startups are mostly missing (layoffs.fyi fills that gap).
 *
 * https://edd.ca.gov/en/jobs_and_training/layoff_services_warn
 */
import { createHash } from "node:crypto";
import { readSheet, excelDate, type Cell } from "./xlsx";
import { bayAreaCounty, cleanCompanyName, companyKey, headcount, isTechIndustry } from "./normalize";
import type { LayoffEventInput } from "./types";

export const EDD_WARN_URL = "https://edd.ca.gov/siteassets/files/jobs_and_training/warn/warn_report1.xlsx";
export const EDD_WARN_PAGE = "https://edd.ca.gov/en/jobs_and_training/layoff_services_warn";

const norm = (v: Cell) => String(v ?? "").replace(/\s+/g, " ").trim().toLowerCase();

/** Column positions from the header row ("County/Parish", "Notice Date", ...). */
function columns(header: Cell[]) {
  const find = (re: RegExp) => header.findIndex((h) => re.test(norm(h)));
  const cols = {
    county: find(/^county/),
    notice: find(/^notice/),
    processed: find(/^processed/),
    effective: find(/^effective/),
    company: find(/^company/),
    kind: find(/layoff|closure/),
    employees: find(/employees/),
    address: find(/^address/),
    industry: find(/industry/),
  };
  return cols.company >= 0 && cols.notice >= 0 && cols.employees >= 0 ? cols : null;
}

/** A stable id for a notice: the same notice keeps it across reports. */
export function eddKey(company: string, address: string, noticeOn: string): string {
  return createHash("sha1").update(`${company.toLowerCase()}|${address.toLowerCase()}|${noticeOn}`).digest("hex").slice(0, 20);
}

/** Parses the WARN report workbook into layoff events (all of California; bay_area flags the Bay Area). Pure. */
export function parseEddWarn(xlsx: Buffer): LayoffEventInput[] {
  const rows = readSheet(xlsx, (name) => /detailed\s+warn\s+report/i.test(name));
  const headerAt = rows.findIndex((r) => columns(r));
  if (headerAt < 0) throw new Error("EDD WARN report: header row not found");
  const c = columns(rows[headerAt])!;
  const at = (r: Cell[], i: number) => (i >= 0 ? (r[i] ?? null) : null);
  const out: LayoffEventInput[] = [];
  for (const r of rows.slice(headerAt + 1)) {
    const raw = String(at(r, c.company) ?? "").trim();
    const processedOn = excelDate(at(r, c.processed));
    // A notice date typed wrong (a year off) falls back to when EDD processed it.
    let noticeOn = excelDate(at(r, c.notice)) ?? processedOn;
    if (noticeOn && processedOn && Math.abs(Date.parse(noticeOn) - Date.parse(processedOn)) > 180 * 86400_000) noticeOn = processedOn;
    if (!raw || !noticeOn) continue;
    const company = cleanCompanyName(raw);
    const key = companyKey(raw);
    if (!key) continue;
    const county = String(at(r, c.county) ?? "").trim() || null;
    // Two spaces separate street and city ("1 DNA Way  South San Francisco CA 94080"): keep them.
    const address = String(at(r, c.address) ?? "").replace(/\s{3,}/g, "  ").trim() || null;
    const industry = String(at(r, c.industry) ?? "").trim() || null;
    const kindText = norm(at(r, c.kind));
    out.push({
      source: "ca_warn",
      source_key: eddKey(raw, address ?? "", noticeOn),
      company,
      company_raw: raw,
      company_key: key,
      announced_on: noticeOn,
      effective_on: excelDate(at(r, c.effective)),
      employees: headcount(at(r, c.employees)),
      percent: null,
      kind: kindText.includes("closure") ? "closure" : kindText.includes("relocation") ? "relocation" : "layoff",
      county,
      address,
      industry,
      country: "United States",
      bay_area: !!bayAreaCounty(county),
      tech: isTechIndustry(industry),
      source_url: EDD_WARN_PAGE,
      about: null,
    });
  }
  return out;
}

export async function fetchEddWarn(): Promise<LayoffEventInput[]> {
  // EDD's site rejects requests without a browser-like user agent.
  const res = await fetch(EDD_WARN_URL, { headers: { "user-agent": "Mozilla/5.0 (compatible; layoff-tracker)" }, signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`EDD WARN report: HTTP ${res.status}`);
  return parseEddWarn(Buffer.from(await res.arrayBuffer()));
}
