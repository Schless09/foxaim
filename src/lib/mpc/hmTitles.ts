/**
 * Who hires for a desk, from titles alone. A desk is a role family and a track
 * ("software_backend:ic"). Rules, not a model: the person must lead (manager, head, director,
 * VP, chief, founder), must be in the desk's function, and must not be in recruiting or sales
 * unless that is the desk. Then the level that fits the track wins: an engineering manager for
 * an IC engineer, a director or VP for a manager, the CTO or CEO for an executive. At a small
 * company the founders and CTO hire directly, so they rank higher there.
 */
import type { MpcSearchTrack } from "@/lib/mpc/sharedSearchKey";
import { classifyJobRole } from "@/lib/mpc/shared/role-classify";
import { normalizeCompanyDomain } from "@/lib/mpc/sharedSearchPlan";

export type MpcHmDesk = { family: string; track: MpcSearchTrack };

export const MPC_HM_PICKS = 3;

export function mpcHmDeskKey(desk: MpcHmDesk): string {
  return `${desk.family || "unknown"}:${desk.track}`;
}

export function mpcHmDeskFromKey(key: string): MpcHmDesk {
  const [family, track] = key.split(":");
  return { family: family || "unknown", track: track === "manager" || track === "executive" ? track : "ic" };
}

type Fn = { id: string; words: RegExp; chief: RegExp; search: string[] };

const ENGINEERING: Fn = {
  id: "engineering",
  words: /\b(engineering|engineer|software|platform|infrastructure|infra|backend|back-end|frontend|front-end|full[- ]?stack|mobile|ios|android|devops|sre|reliability|cloud|systems|technology|technical|tech|r&d|research and development|architecture|software development)\b/i,
  chief: /\b(cto|chief technology officer|chief technical officer|vp,? (of )?engineering|vice president,? (of )?engineering|head of engineering|svp,? engineering)\b/i,
  search: ["Engineering Manager", "Director of Engineering", "Head of Engineering", "VP Engineering", "CTO"],
};

const DATA: Fn = {
  id: "data",
  words: /\b(data|analytics|machine learning|ml|ai|artificial intelligence|science|research|engineering|platform)\b/i,
  chief: /\b(cto|chief data officer|cdo|chief ai officer|vp,? (of )?(data|engineering|ai)|head of (data|ai|ml|engineering))\b/i,
  search: ["Data Engineering Manager", "Head of Data", "Director of Data", "Head of AI", "Engineering Manager", "VP Engineering", "CTO"],
};

const SECURITY: Fn = {
  id: "security",
  words: /\b(security|infosec|cyber|trust|engineering|infrastructure)\b/i,
  chief: /\b(ciso|chief information security officer|cto|head of security|vp,? (of )?security)\b/i,
  search: ["Security Engineering Manager", "Head of Security", "CISO", "VP Engineering", "CTO"],
};

const PRODUCT: Fn = {
  id: "product",
  words: /\b(product)\b/i,
  chief: /\b(cpo|chief product officer|vp,? (of )?product|head of product)\b/i,
  search: ["Group Product Manager", "Director of Product", "Head of Product", "VP Product", "CPO"],
};

const DESIGN: Fn = {
  id: "design",
  words: /\b(design|ux|user experience|creative)\b/i,
  chief: /\b(chief design officer|vp,? (of )?design|head of design)\b/i,
  search: ["Design Manager", "Head of Design", "Director of Design", "VP Design"],
};

const SALES: Fn = {
  id: "sales",
  words: /\b(sales|revenue|business development|account|commercial|go[- ]to[- ]market|gtm)\b/i,
  chief: /\b(cro|chief revenue officer|chief sales officer|vp,? (of )?sales|head of sales)\b/i,
  search: ["Sales Manager", "Director of Sales", "Head of Sales", "VP Sales", "CRO"],
};

const MARKETING: Fn = {
  id: "marketing",
  words: /\b(marketing|growth|brand|demand|content|communications)\b/i,
  chief: /\b(cmo|chief marketing officer|vp,? (of )?marketing|head of marketing)\b/i,
  search: ["Marketing Manager", "Director of Marketing", "Head of Marketing", "VP Marketing", "CMO"],
};

const PEOPLE: Fn = {
  id: "people",
  words: /\b(people|talent|recruiting|recruitment|hr|human resources)\b/i,
  chief: /\b(chro|chief people officer|vp,? (of )?people|head of (people|talent))\b/i,
  search: ["Head of Talent", "Head of People", "Director of Recruiting", "VP People"],
};

function fnForFamily(family: string): Fn | null {
  const f = family.toLowerCase();
  if (/^(data_|analytics|ml_|mlops|quant_research|data$)/.test(f) || f === "ml_engineering") return DATA;
  if (/^security_/.test(f)) return SECURITY;
  if (/^(software_|platform_|qa_|network_systems|technical_program|solutions_architecture|technical_support|technical_writing)/.test(f)) return ENGINEERING;
  if (f === "product_management") return PRODUCT;
  if (/design/.test(f) && f !== "interior_design") return DESIGN;
  if (/^sales_|revops|account_management|customer_success/.test(f)) return SALES;
  if (/marketing/.test(f)) return MARKETING;
  if (/talent_acquisition|people_operations|total_rewards/.test(f)) return PEOPLE;
  return null;
}

const LEADS = /\b(manager|mgr|head|director|vp|vice president|svp|evp|chief|cto|ceo|cpo|cmo|cro|ciso|cdo|founder|co-founder|cofounder|president|lead|leader|principal)\b/i;
const NEVER = /\b(intern|internship|assistant|coordinator|student|former|ex-|retired|freelance|consultant|advisor|adviser|board member|investor)\b/i;
const OUTSIDE_TECH = /\b(recruit|recruiting|talent|sourcer|people partner|hr|human resources|sales|account executive|account manager|account|marketing|customer success|finance|accounting|legal|office manager)\b/i;
/** Engineering that isn't software, and engineering titles that run operations rather than hire. */
const NOT_SOFTWARE = /\b(mechanical|manufacturing|building|electrical|civil|construction|hardware|chemical|process|facilities|industrial|structural|field|solutions|support|strategy|operations|enablement|chief of staff|real estate)\b/i;
const FOUNDER = /\b(founder|co-founder|cofounder|ceo|chief executive|president)\b/i;

/** Employees, from a size label like "11-50" or "51-200 employees"; null when unknown. */
export function mpcHeadcount(label: string): number | null {
  const nums = (label || "").replace(/,/g, "").match(/\d+/g);
  if (!nums?.length) return null;
  return Number(nums[nums.length - 1]);
}

export type MpcHmCandidate = { slug: string; full_name: string; title: string };

/**
 * How well a title fits as the hiring manager for this desk: 0 is no, higher is better.
 * `headcount` (top of the size band) makes founders and the CTO first at small companies.
 */
export function mpcHmTitleScore(title: string, desk: MpcHmDesk, headcount: number | null = null): number {
  const t = (title || "").trim();
  if (!t || NEVER.test(t) || !LEADS.test(t)) return 0;
  const fn = fnForFamily(desk.family) ?? ENGINEERING;
  const small = headcount != null && headcount <= 50;
  const mid = headcount != null && headcount <= 200;
  const isFounder = FOUNDER.test(t);
  const isChief = fn.chief.test(t);
  const inFunction = fn.words.test(t) || isChief;
  // A founder who is also the CTO is in function; a pure CEO is only a fallback outside small companies.
  if (isFounder && !inFunction) {
    if (desk.track === "executive") return small ? 6 : mid ? 4 : 2;
    return small ? 5 : mid ? 2 : 1;
  }
  if (!inFunction) return 0;
  // A sales, recruiting or account title stays out of a technical desk even when it says "technical".
  if (fn !== SALES && fn !== MARKETING && fn !== PEOPLE && OUTSIDE_TECH.test(t)) return 0;
  if (fn === PEOPLE ? false : /\b(recruit|talent|sourcer)\b/i.test(t)) return 0;
  if ((fn === ENGINEERING || fn === DATA) && NOT_SOFTWARE.test(t) && !/\b(software|platform|infrastructure|backend|frontend|cloud|data|ml|ai)\b/i.test(t)) return 0;

  const level = /\b(chief|cto|cpo|cmo|cro|ciso|cdo)\b/i.test(t)
    ? "chief"
    : /\b(vp|vice president|svp|evp)\b/i.test(t)
      ? "vp"
      : /\bhead\b/i.test(t)
        ? "head"
        : /\bdirector\b/i.test(t)
          ? "director"
          : /\b(manager|mgr)\b/i.test(t)
            ? "manager"
            : "lead";
  const table: Record<MpcSearchTrack, Record<string, number>> = {
    ic: { manager: 9, director: 8, head: 8, lead: 5, vp: 6, chief: 5 },
    manager: { manager: 4, director: 9, head: 9, lead: 2, vp: 8, chief: 7 },
    executive: { manager: 1, director: 4, head: 6, lead: 0, vp: 8, chief: 9 },
  };
  let score = table[desk.track][level] ?? 0;
  // Small companies: the CTO / VP hires every engineer.
  if (small && (level === "chief" || level === "vp" || level === "head")) score += 4;
  if (!small && headcount != null && headcount > 1000 && level === "chief" && desk.track === "ic") score -= 3;
  // The desk's own word in the title (backend for a backend role, data for data) is a closer fit.
  const own = desk.family.split("_").find((w) => w.length > 2 && !["software", "engineering", "general", "management"].includes(w));
  if (own && new RegExp(`\\b${own}`, "i").test(t)) score += 1;
  if (isFounder) score += 1;
  return Math.max(0, score);
}

/** The best few people for the desk, best first, one per person. */
export function mpcPickHiringManagers<T extends MpcHmCandidate>(people: T[], desk: MpcHmDesk, headcount: number | null = null, max = MPC_HM_PICKS): Array<T & { score: number }> {
  const seen = new Set<string>();
  return people
    .map((p) => ({ ...p, score: mpcHmTitleScore(p.title, desk, headcount) }))
    .filter((p) => p.score > 0 && p.full_name.trim())
    .sort((a, b) => b.score - a.score || a.full_name.localeCompare(b.full_name))
    .filter((p) => {
      const key = p.slug.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, max);
}

/** Titles to ask a paid search for. */
export function mpcHmSearchTitles(desk: MpcHmDesk, headcount: number | null = null): string[] {
  const fn = fnForFamily(desk.family) ?? ENGINEERING;
  const titles = [...fn.search];
  if (headcount == null || headcount <= 200) titles.push("Founder", "Co-Founder", "CEO");
  return titles;
}

/** LinkedIn member slug from a profile URL ("in/jane-doe-123"), lowercased; "" when not a profile. */
export function mpcLinkedinSlug(url: string): string {
  const m = (url || "").match(/linkedin\.com\/(?:in|pub)\/([^/?#]+)/i);
  if (m) {
    try {
      return decodeURIComponent(m[1]).toLowerCase();
    } catch {
      return m[1].toLowerCase();
    }
  }
  const bare = (url || "").trim().toLowerCase();
  return /^[a-z0-9\-_%.]{3,100}$/.test(bare) ? bare : "";
}

export function mpcLinkedinUrl(slug: string): string {
  return slug ? `https://www.linkedin.com/in/${slug}` : "";
}

/** Job-board and form hosts that sometimes stand in for the employer's domain. */
const NOT_EMPLOYER = /(^|\.)(greenhouse\.io|lever\.co|ashbyhq\.com|workable\.com|myworkdayjobs\.com|workday\.com|smartrecruiters\.com|bamboohr\.com|jobvite\.com|icims\.com|breezy\.hr|recruitee\.com|rippling\.com|forms\.gle|google\.com|linkedin\.com|wellfound\.com|ycombinator\.com|notion\.site|typeform\.com)$/i;

/** The employer's domain, or "" when the job only has a job-board or form host. */
export function mpcHmEmployerDomain(domain: string): string {
  // A careers or jobs subdomain is the employer's site ("careers.roblox.com" is roblox.com).
  const d = normalizeCompanyDomain(domain).replace(/^(careers|jobs|job|apply|hiring|work|join)\./, "");
  return d && d.includes(".") && !NOT_EMPLOYER.test(d) ? d : "";
}

type DeskSearch = { role_kind: string; role_family: string; role_track: MpcSearchTrack };

/** The desk a job sits on: its search's family (or the title's, for a title search) and track. */
export function mpcJobDesk(job: { title: string; search_id?: string }, searches: Map<string, DeskSearch>): MpcHmDesk {
  const search = job.search_id ? searches.get(job.search_id) : undefined;
  const family = search?.role_kind === "family" && search.role_family ? search.role_family : classifyJobRole(job.title).role_family;
  return { family: family || "unknown", track: search?.role_track ?? "ic" };
}

/** Where a job's hiring managers are saved: `${domain}|${desk}`, or "" with no employer domain. */
export function mpcHmKey(job: { title: string; company_domain: string; search_id?: string }, searches: Map<string, DeskSearch>): string {
  const domain = mpcHmEmployerDomain(job.company_domain);
  return domain ? `${domain}|${mpcHmDeskKey(mpcJobDesk(job, searches))}` : "";
}
