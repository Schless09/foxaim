import { parseHeadcountRange } from "@/lib/mpc/shared/company-sizes";
import { normalizeCompanyName } from "@/lib/mpc/shared/company-name";

/**
 * One company size from the warehouse's several records for a company, built so a stated size
 * want never disqualifies a company on a size we aren't sure of.
 *
 * The warehouse often holds a company more than once, and some copies are wrong. hp.com has
 * three 10001+ records and two "1-10" ones marked self-employed (someone's own profile naming
 * HP). google.com's "11-50" record is a different company (Sahyadri Engineering) that gave
 * google.com as its website. And some real copies just disagree: Pinterest has both 10001+ and
 * 11-50. A job is linked to just one record, which let HP through a candidate's 1-200 want.
 *
 * Rule:
 *  1. Only records that are this company: same name as the job's company, never a self-employed
 *     stub (unless that's all there is). No record with the name means the domain isn't really
 *     theirs (a Pinterest posting gave forms.gle as its website): unknown.
 *  2. They agree → that size.
 *  3. They disagree but their ranges join up (51-100 and 51-200) → the joined range (51-200).
 *     A want only counts it a miss when the whole range is outside it.
 *  4. They disagree with a gap (11-50 and 10001+) → unknown, which never disqualifies.
 * Missing a big company is a lesser error than wrongly disqualifying a right one.
 */

export type MpcCompanySizeRecord = {
  name?: string | null;
  company_size?: string | null;
  ipo_status?: string | null;
};

function isSelfEmployed(record: MpcCompanySizeRecord): boolean {
  return /self[\s_-]?employed/i.test(String(record.ipo_status || ""));
}

/**
 * The size the given sizes agree on: the one size, the joined range when their ranges touch or
 * overlap, or "" when they leave a gap (or none can be read). Unreadable sizes are ignored.
 */
export function mpcAgreedCompanySize(sizes: Array<string | null | undefined>): string {
  const readable = new Map<string, { min: number; max: number }>();
  for (const raw of sizes) {
    const size = String(raw || "").trim();
    const range = parseHeadcountRange(size);
    if (range && !readable.has(size)) readable.set(size, range);
  }
  if (readable.size <= 1) return [...readable.keys()][0] || "";
  const ranges = [...readable.values()].sort((a, b) => a.min - b.min || a.max - b.max);
  const min = ranges[0]!.min;
  let max = ranges[0]!.max;
  for (const range of ranges.slice(1)) {
    if (range.min > max + 1) return "";
    max = Math.max(max, range.max);
  }
  return max === Number.POSITIVE_INFINITY ? `${min}+` : `${min}-${max}`;
}

/**
 * A company's size from its warehouse records (see the rule above). "" when unsure. Pass the
 * job's company names; leave them out only when the records were already picked by name.
 */
export function mpcResolveCompanySize(records: MpcCompanySizeRecord[], companyNames?: string[]): string {
  const real = records.filter((record) => !isSelfEmployed(record));
  const candidates = real.length ? real : records;
  if (!companyNames) return mpcAgreedCompanySize(candidates.map((record) => record.company_size));
  const names = new Set(companyNames.map(normalizeCompanyName).filter(Boolean));
  const named = candidates.filter((record) => names.has(normalizeCompanyName(record.name)));
  return mpcAgreedCompanySize(named.map((record) => record.company_size));
}

/**
 * Bigger than the want is only a clear miss past this multiple of the top of the want: data
 * rarely overstates headcount once borrowed records are gone (a 1-200 want misses 501+).
 */
const CLEAR_MISS_BIGGER = 2;
/**
 * Smaller than the want is only a clear miss past this multiple: stubs and thin records
 * understate headcount (Substack and Kikoff, ~100 people, are listed 1-10).
 */
const CLEAR_MISS_SMALLER = 10;

/**
 * Is a company size that misses a stated want far enough off to disqualify? A near miss stays
 * qualified (ranked lower, the miss still shown), since a wrong disqualification hides a right
 * company and the warehouse's size is often off by a band. Unreadable sizes are never a miss.
 */
export function mpcCompanySizeMissIsClear(wantedSizes: string[], companySize: string | null | undefined): boolean {
  const company = parseHeadcountRange(companySize);
  const wanted = wantedSizes.map((size) => parseHeadcountRange(size)).filter((range) => range !== null);
  if (!company || !wanted.length) return false;
  const wantMin = Math.min(...wanted.map((range) => range!.min));
  const wantMax = Math.max(...wanted.map((range) => range!.max));
  if (company.min > wantMax) return company.min > wantMax * CLEAR_MISS_BIGGER;
  if (company.max < wantMin) return wantMin > company.max * CLEAR_MISS_SMALLER;
  return false;
}
