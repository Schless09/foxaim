/**
 * Pulls a current job title and company out of a LinkedIn headline, so people
 * can be matched to companies without a profile read per person.
 *
 * Recognized shapes (first match wins):
 *   "VP Sales at Stripe", "Engineer @ Stripe", "Engineer @stripe"
 *   "Founder of Acme" (founder, owner, CEO, president, partner only)
 * "ex-Google", "Prev: Meta", "Formerly at Uber" are past companies, never the
 * current one. Education ("MSCS @ UCLA", "Student at Duke") is skipped.
 * Headlines without a recognizable company return company: null rather than a
 * guess. On 2,900 real headlines with a known employer, "at"/"@" named the
 * right company 88% of the time (most misses were stale headlines), while
 * "VP Sales | Stripe", "Engineer - AI Builder" and "VP Sales, West" were wrong
 * about half the time or more, so those shapes are not used.
 */

export type ParsedHeadline = {
  title: string | null;
  company: string | null;
  pastCompanies: string[];
  /** Which shape the company came from. */
  via: "at" | "of" | null;
};

const TITLE_WORDS = [
  "founder", "co-founder", "cofounder", "ceo", "cto", "coo", "cfo", "cmo", "cro", "cpo", "ciso", "cio", "chief",
  "president", "vp", "svp", "evp", "avp", "vice president", "director", "head", "manager", "lead", "principal",
  "partner", "owner", "engineer", "developer", "designer", "scientist", "analyst", "consultant", "architect",
  "recruiter", "talent", "advisor", "adviser", "associate", "officer", "specialist", "coordinator", "executive",
  "intern", "student", "researcher", "professor", "investor", "operator", "chair", "chairman", "board member",
  "member", "account", "sales", "marketing", "product", "growth", "operations", "strategist", "attorney", "lawyer",
  "counsel", "accountant", "editor", "writer", "producer", "nurse", "physician", "doctor", "teacher", "trainer",
  "administrator", "assistant", "representative", "rep", "bdr", "sdr", "ae", "gm", "general manager", "md",
  "managing director", "staff", "senior", "sr", "junior", "jr", "fellow", "entrepreneur", "programmer",
];
const TITLE_RE = new RegExp(`(^|[^a-z])(${TITLE_WORDS.map((w) => w.replace(/[-\s]/g, "[-\\s]?")).join("|")})(?=$|[^a-z])`, "i");
/** Titles that can be followed by "of <Company>" (unlike "Head of Sales"). */
const OF_TITLE_RE = /^(co-?\s?founder|founder|owner|ceo|president|managing partner|partner|chairman|chair)(\s*(&|and|\/)\s*(ceo|cto|coo|president|owner|founder))?$/i;
const PAST_RE = /^(?:ex[-\s]|ex\b|prev(?:iously)?\b[:\s]*|formerly\b|former\b|past\b[:\s]*|alum(?:ni|nus|na)?\b(?:\s+of)?[:\s]*)\s*(?:at\s+|@\s*)?/i;
/** Separators between independent parts of a headline. */
const SEGMENT_SPLIT = /\s*[|•·]\s*|\s+[–—]\s+|\s+-{1,2}\s+|\s*;\s*|\s+[^\p{L}\p{N}\s&@+.,'’()\-]+\s+/u;

const clean = (s: string) => s.replace(/\s+/g, " ").replace(/^[^\p{L}\p{N}@]+|[^\p{L}\p{N})]+$/gu, "").trim();
const hasTitle = (s: string) => TITLE_RE.test(s);
/** "MSCS @ UCLA", "Student at Duke", "PhD candidate at MIT": a school, not an employer. */
const EDUCATION_RE = /^(?:(?:incoming\s+|medical\s+|grad(?:uate)?\s+|undergrad(?:uate)?\s+|phd\s+|mba\s+|ms\s+|bs\s+)*(?:student|candidate|graduate|alumn(?:us|a|i)?|undergrad|freshman|sophomore|junior|senior)|(?:m\.?s\.?|b\.?s\.?|b\.?a\.?|m\.?a\.?|mba|phd|ph\.d\.?|mscs|bscs|ms\s?cs|bs\s?cs|hbsc|bsc|msc|meng|beng|mph|md|jd)\b.*)$/i;
/** Company names start with an uppercase letter, digit or non-Latin letter; "at scale" is not a company. */
const looksLikeCompany = (s: string) => {
  if (!s || s.length > 80) return false;
  const first = s[0];
  if (/[a-z]/.test(first)) return false;
  if (!/[\p{L}\p{N}]/u.test(first)) return false;
  return s.split(/\s+/).length <= 8;
};

/** Trims what usually follows the company: ", building X", " (YC W24)", " and Advisor at Y", "!". */
function trimCompany(raw: string): string {
  let s = raw.replace(/\([^)]*\)/g, " ");
  s = s.split(/\s*,\s+|\s+[-–—]\s+|\s+\|\s*|\s+[•·]\s+|\.\s+|\s+(?:where|helping|building|working|focused|focusing|doing|on a mission)\b/i)[0];
  // "Acme & Advisor at Other" / "Acme and Board Member @ Other": cut before the second role.
  const second = s.search(/\s+(?:&|and|\+)\s+[^@]*(?:\s+at\s+|@)/i);
  if (second > 0) s = s.slice(0, second);
  return clean(s);
}

function splitPast(seg: string): string[] {
  const body = seg.replace(PAST_RE, "");
  return body
    .split(/\s*,\s*|\s+&\s+|\s+and\s+|\s*\/\s*|\s+\+\s+/)
    .map((c) => clean(c.replace(/^(?:ex[-\s]|@\s*|at\s+)/i, "")))
    .filter((c) => c.length > 1 && looksLikeCompany(c));
}

export function parseHeadline(headline: string | null | undefined): ParsedHeadline {
  const result: ParsedHeadline = { title: null, company: null, pastCompanies: [], via: null };
  if (!headline) return result;
  // Parenthesized asides ("(YC S25)", "(ex. Headspace, Amex)") never hold the current company.
  const text = headline.replace(/\s+/g, " ").replace(/\([^()]*\)/g, " ").replace(/\s+/g, " ").trim();
  if (!text || text === "--") return result;

  const segments: string[] = [];
  for (const raw of text.split(SEGMENT_SPLIT)) {
    const seg = clean(raw);
    if (!seg) continue;
    // "Engineer at Stripe, ex-Google, ex-Meta": past companies after a comma.
    const pastAt = seg.search(/,\s*(?:ex[-\s]|prev(?:iously)?\b|formerly\b|former\b)/i);
    if (pastAt > 0) {
      segments.push(clean(seg.slice(0, pastAt)));
      result.pastCompanies.push(...splitPast(clean(seg.slice(pastAt + 1))));
      continue;
    }
    if (PAST_RE.test(seg) && /^(ex|prev|formerly|former|past|alum)/i.test(seg)) {
      // "Former VP at Uber" is a past job; "ex-Google" a past company.
      const at = seg.match(/\s(?:at|@)\s*(.+)$/i);
      if (at) {
        const c = trimCompany(at[1]);
        if (looksLikeCompany(c)) result.pastCompanies.push(c);
      } else {
        result.pastCompanies.push(...splitPast(seg));
      }
      continue;
    }
    segments.push(seg);
  }

  // Strong shapes, in order of segments.
  for (const seg of segments) {
    const at = seg.match(/^(.*?)(?:\s+at\s+|\s*@\s*)(.+)$/i);
    if (at && (EDUCATION_RE.test(clean(at[1])) || clean(at[1]).split(/\s+/).length > 8 || /[:/]$/.test(at[1]))) continue;
    if (at) {
      const title = clean(at[1]);
      let company = trimCompany(at[2]);
      if (at[0].includes("@") && company && /^[a-z0-9]/.test(company)) company = company[0].toUpperCase() + company.slice(1);
      if (looksLikeCompany(company) && !/^(the )?(moment|scale|heart|intersection|crossroads|forefront|edge)\b/i.test(company)) {
        return { ...result, title: title || null, company, via: "at" };
      }
    }
    const of = seg.match(/^(.+?)\s+of\s+(.+)$/i);
    if (of && OF_TITLE_RE.test(clean(of[1]))) {
      const company = trimCompany(of[2]);
      if (looksLikeCompany(company)) return { ...result, title: clean(of[1]), company, via: "of" };
    }
  }

  // No company: keep a title if the first part reads like one.
  const first = segments[0] ? clean(segments[0].split(/\s+at\s+|\s*@\s*/i)[0]) : "";
  if (first && hasTitle(first) && !EDUCATION_RE.test(first) && first.length <= 120) result.title = first;
  return result;
}
