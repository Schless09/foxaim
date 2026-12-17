/**
 * Does a company fit an industry the candidate wants? One matcher for both paths: job posts
 * (matchFilter.ts, industry names only) and signal companies (peopleSignals.ts, which also
 * have warehouse category tags and a summary). Pure.
 *
 * Everything matches on whole words. Substrings made "biotech" a hardware want (b-IOT-ech),
 * "medtech" an education want (m-EDTECH), and "Hospitality" a hospital.
 */

/** Words too generic to say two industries are the same ("data processing" vs "Data Collection"). */
const INDUSTRY_STOPWORDS = new Set([
  "and", "the", "of", "services", "service", "industry", "tech", "technology", "software",
  "data", "information", "internet", "online", "digital", "solution", "system", "product",
  "management", "development", "tool",
  // How a recruiter describes a company, not what it does ("clinical stage biotech", "early stage").
  "stage", "early", "late", "series", "startup", "company", "companie", "based", "backed", "focused",
]);

const INDUSTRY_ALIASES: Array<[RegExp, string]> = [
  [/\bfin ?tech\b/g, "financial"],
  [/\bhealth ?tech\b|\bhealthcare\b|\bhealth care\b/g, "health"],
  [/\bed ?tech\b/g, "education"],
  [/\bprop ?tech\b/g, "real estate"],
  [/\binsur ?tech\b/g, "insurance"],
  [/\bsaas\b/g, "software"],
];

function industryTokens(value: string): Set<string> {
  let text = String(value || "").toLowerCase();
  for (const [pattern, replacement] of INDUSTRY_ALIASES) text = text.replace(pattern, ` ${replacement} `);
  return new Set(
    text
      .split(/[^a-z]+/)
      .map((token) => token.replace(/s$/, ""))
      .filter((token) => token.length > 2 && !INDUSTRY_STOPWORDS.has(token))
  );
}

export function industriesOverlap(wanted: string[], actual: string[]): boolean {
  const actualTokens = new Set(actual.flatMap((value) => [...industryTokens(value)]));
  return wanted.some((value) => [...industryTokens(value)].some((token) => actualTokens.has(token)));
}

/** The first of the job's industries that shares a word with any wanted one. */
export function overlappingIndustry(wanted: string[], actual: string[]): string | null {
  const wantedTokens = new Set(wanted.flatMap((value) => [...industryTokens(value)]));
  return actual.find((value) => [...industryTokens(value)].some((token) => wantedTokens.has(token))) || null;
}

export type IndustryMatchCompany = {
  /** Warehouse industry names ("Advertising & Marketing"). */
  industries: string[];
  /** Warehouse tags: b2b, b2c, saas, e-commerce, media, mobile, hardware, b2g… */
  categories: string[];
  /** The warehouse's one-paragraph company summary (for tech niches). */
  summary?: string;
};

type IndustryRule = {
  /** Recruiter wording. Every alternative starts on a word boundary. */
  want: RegExp;
  /** Whole words (a trailing s allowed) to find in the warehouse industry names. */
  industries: string[];
  /** Industry names the rule must not claim even when a word fits ("Consumer Electronics & Computers Retail" isn't hardware). */
  notIndustries?: RegExp;
  /**
   * For niches read from the description: industry names a company in it would carry, though
   * most companies with them aren't in it ("Software" for dev tools). Without a description
   * that's unknown; a company with none of them ("Truck Transportation") is out.
   */
  maybeIndustries?: string[];
  /**
   * Says what kind of company, not which market ("software", "AI"). Next to a market rule
   * ("healthcare SaaS") the market decides; a hit here alone only means it might be one.
   */
  broad?: boolean;
  categories: string[];
  describe?: RegExp;
};

/**
 * Recruiter-style industries ("AdTech", "health tech", "B2B SaaS") → what to look for in the
 * warehouse: words in its industry names ("Advertising & Marketing"), its category tags, and
 * (for tech niches, where industry names are too coarse) the company's own description.
 *
 * A niche ("dev tools", "accounting") must not fall back to a broad tag: "dev tools" used to
 * share the SaaS rule, so every SaaS-tagged company counted as a dev-tools company.
 */
const INDUSTRY_RULES: IndustryRule[] = [
  {
    want: /\b(?:ad ?tech|advertis|mar ?tech|marketing tech)/i,
    industries: ["advertising"],
    categories: [],
    describe: /\b(ad ?tech|advertising (platform|technology)|programmatic|ad (network|exchange|server|platform)s?|demand-side|supply-side|marketing (platform|automation|technology))\b/i,
  },
  {
    want: /\b(?:dev ?tools?|developer (?:tools?|platform|experience|productivity)|dev ?ops)/i,
    industries: [],
    maybeIndustries: ["software", "internet", "information technology", "it services"],
    categories: [],
    describe: /\b(dev ?tools?|developer (tools?|tooling|platform|experience|productivity|infrastructure)|devops|ci\/cd|for (software )?(developers|engineers|engineering teams)|(helps|lets|enables) (developers|engineers|engineering teams)|sdks?|open[- ]source|observability|code (review|quality|generation|editor))\b/i,
  },
  {
    want: /\b(?:saas|software|b2b tech)/i,
    broad: true,
    industries: ["software"],
    categories: ["saas"],
    describe: /\b(saas|software-as-a-service|cloud-based (platform|software))\b/i,
  },
  {
    want: /\b(ai|ml|llm|machine learning|deep learning|artificial intelligence|data|analytics)\b/i,
    broad: true,
    industries: ["artificial intelligence"],
    maybeIndustries: ["software", "internet", "information technology", "it services", "research"],
    categories: [],
    describe: /\b(artificial intelligence|machine learning|ai-(powered|native|driven)|generative ai|\bai\b (platform|company|models?)|llms?|large language models?|data (platform|infrastructure|warehouse|pipelines?)|analytics platform)\b/i,
  },
  {
    want: /\b(?:account(?:ing|ancy)|audit|bookkeep|tax\b|financial (?:close|reporting)|sox\b|grc\b)/i,
    industries: ["accounting"],
    categories: [],
    describe: /\b(accounting|accountants?|audit(s|ing|ors?)?|bookkeeping|accounts (payable|receivable)|financial (close|reporting)|month-end close|tax (compliance|software|filing|platform)|sox|internal controls?)\b/i,
  },
  {
    // Drug and therapy makers. Not every healthcare company: a biotech want isn't a hospital.
    want: /\b(?:bio ?tech|bio ?pharma|pharma|biolog|life sciences?|therapeutic|drug (?:discovery|development)|clinical[- ]stage|genomic)/i,
    industries: ["biotechnology", "pharmaceutical"],
    categories: [],
    describe: /\b(biotech(nology)?|biopharma(ceutical)?|therapeutics?|drug (discovery|development)|clinical[- ]stage|clinical trials?|life sciences?|genomics?|biologics?)\b/i,
  },
  {
    want: /\b(?:health|med ?tech|medical|clinical(?![- ]stage)|digital health|hospitals?\b|patient|diagnostic|care ?tech)/i,
    industries: ["healthcare", "health care", "hospital", "medical", "physicians", "mental health", "elderly care", "dental"],
    categories: [],
    describe: /\b(health ?tech|digital health|healthcare|clinical|patients?|telehealth|medical)\b/i,
  },
  {
    // The broad terms take in drug and device makers too; healthtech and digital health don't.
    want: /\b(?:healthcare|health care|life sciences?)\b/i,
    industries: ["pharmaceutical", "biotechnology", "medical devices", "medical laboratories"],
    categories: [],
  },
  {
    want: /\b(?:fin ?tech|payments?|banking|lending|insur|reinsur|wealth|crypto|financial|neobank)/i,
    industries: ["banking", "lending", "credit cards", "transaction processing", "insurance", "investment", "financial", "finance"],
    categories: [],
    describe: /\b(fintech|payments?|banking|lending|insurtech|neobank|financial (services|technology|infrastructure))\b/i,
  },
  { want: /\b(?:e-?commerce|retail|dtc|d2c|consumer|marketplace|cpg)/i, industries: ["retail", "e-commerce", "consumer"], categories: ["e-commerce", "b2c"] },
  {
    // "Machine learning" is AI, not education.
    want: /\b(?:ed ?tech|education|(?<!(?:machine|deep|reinforcement)[ -])learning)/i,
    industries: ["education", "colleges", "training", "e-learning", "schools"],
    categories: ["education"],
  },
  { want: /\b(?:prop ?tech|real estate|construction)/i, industries: ["real estate", "construction"], categories: [] },
  { want: /\b(?:logistics|supply chain|freight|shipping|transport)/i, industries: ["freight", "logistics", "trucking", "transportation", "shipping"], categories: [] },
  { want: /\b(?:cyber|security)/i, industries: ["security"], categories: [], describe: /\b(cyber ?security|security platform|threat|zero trust)\b/i },
  { want: /\b(?:climate|clean ?tech|energy|renewable|sustainab)/i, industries: ["energy", "renewable", "environmental", "utilities", "electricity"], categories: [] },
  {
    want: /\b(?:media|entertainment|gaming|games|music|streaming)/i,
    industries: ["media", "entertainment", "broadcasting", "gaming", "games", "music", "publishing"],
    categories: ["media"],
  },
  { want: /\b(?:hr ?tech|recruit|staffing|talent|people ops|human resources)/i, industries: ["hr & staffing", "staffing", "human resources"], categories: [] },
  { want: /\blegal/i, industries: ["legal", "law"], categories: [] },
  { want: /\btelecom/i, industries: ["telecommunication", "telephony", "wireless"], categories: [] },
  {
    // "Physical AI" / "embodied AI" means robots, not AI software.
    want: /\b(?:hardware|robotic|iot\b|electronics|physical ai|embodied ai|autonomous (?:systems|vehicles|machines))/i,
    industries: ["electronics", "semiconductor", "computer equipment", "computer hardware", "automation machinery", "industrial machinery"],
    notIndustries: /\b(?:retail|stores?)\b/i,
    categories: ["hardware"],
  },
  { want: /\bsemiconductor/i, industries: ["semiconductor", "electronics"], notIndustries: /\b(?:retail|stores?)\b/i, categories: [] },
  {
    want: /\b(?:manufactur|industrial)/i,
    industries: ["manufacturing", "industrial machinery", "automation machinery", "electronics"],
    notIndustries: /\b(?:retail|stores?)\b/i,
    categories: ["hardware"],
  },
  { want: /\b(?:automotive|mobility|ev\b|electric vehicles?)/i, industries: ["automobile", "automotive", "motor vehicle"], categories: [] },
  { want: /\b(?:gov ?tech|government|public sector)/i, industries: ["government", "federal"], categories: ["b2g"] },
];

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const WORD_PATTERNS = new Map<string, RegExp>();
/** "hospital" finds "Medical & Surgical Hospitals", not "Hospitality". */
function hasWord(industry: string, word: string): boolean {
  let pattern = WORD_PATTERNS.get(word);
  if (!pattern) {
    pattern = new RegExp(`(?:^|[^a-z])${escapeRegExp(word)}(?:s|es)?(?![a-z])`, "i");
    WORD_PATTERNS.set(word, pattern);
  }
  return pattern.test(industry);
}

export type IndustryWantFit = "in" | "out" | "unknown";

/** The AI industry check's answers for one company, by industryWantKey (industryFitServer.ts). */
export type IndustryVerdicts = ReadonlyMap<string, "in" | "out">;

/** One wanted industry as the AI answers are saved: "Health Tech " and "health tech" are one. */
export function industryWantKey(want: string): string {
  return String(want || "").replace(/\s+/g, " ").trim().toLowerCase();
}

type CompanyFacts = { industries: string[]; categories: string[]; summary: string };

function wantFit(want: string, company: CompanyFacts): IndustryWantFit {
  // Funding rows carry the wants the search already matched as their industries.
  const said = want.trim().toLowerCase();
  if (company.industries.some((name) => name.trim().toLowerCase() === said)) return "in";
  const rules = INDUSTRY_RULES.filter((rule) => rule.want.test(want));
  // Nothing knows this niche: shared words with the industry names are the only clue.
  if (!rules.length) return industriesOverlap([want], company.industries) ? "in" : "out";
  let couldTell = false;
  let maybe = false;
  const market = rules.some((rule) => !rule.broad);
  for (const rule of rules) {
    if (market && rule.broad) {
      // "Healthcare SaaS" at a company labelled only "Software": could be, can't tell.
      if (rule.industries.some((word) => company.industries.some((name) => hasWord(name, word)))) maybe = true;
      if (rule.maybeIndustries?.some((word) => company.industries.some((name) => hasWord(name, word)))) maybe = true;
      continue;
    }
    const names = rule.notIndustries ? company.industries.filter((name) => !rule.notIndustries!.test(name)) : company.industries;
    if (rule.industries.some((word) => names.some((name) => hasWord(name, word)))) return "in";
    if (rule.categories.some((tag) => company.categories.includes(tag))) return "in";
    if (rule.describe && company.summary && rule.describe.test(company.summary)) return "in";
    if (!company.summary && rule.maybeIndustries?.some((word) => names.some((name) => hasWord(name, word)))) maybe = true;
    couldTell ||=
      rule.industries.length > 0 ||
      Boolean(rule.maybeIndustries?.length) ||
      (rule.categories.length > 0 && company.categories.length > 0) ||
      Boolean(rule.describe && company.summary);
  }
  // Words no rule covered still count: "Human Resources Software" is a software want, but its
  // "Human Resources" is what a "Human Resources" company shares with it.
  const rest = rules.reduce((text, rule) => text.replace(new RegExp(`(?:${rule.want.source})[a-z]*`, "gi"), " "), want);
  if (rest.trim() && industriesOverlap([rest], company.industries)) return "in";
  // A rule this want relies on can't read anything this company has ("dev tools" from a job
  // post's industry names alone): that's not knowing, not a miss.
  return maybe || !couldTell ? "unknown" : "out";
}

function facts(company: IndustryMatchCompany): CompanyFacts {
  return {
    industries: company.industries.map((value) => String(value || "")).filter(Boolean),
    categories: company.categories.map((value) => String(value || "").toLowerCase()),
    summary: String(company.summary || ""),
  };
}

/** The AI's answer when it gave one (it read what the company does); else the labels. */
function fitFor(want: string, company: CompanyFacts, verdicts: IndustryVerdicts | undefined): IndustryWantFit {
  return verdicts?.get(industryWantKey(want)) ?? wantFit(want, company);
}

/** The wanted industries this company fits, in the candidate's own words. */
export function matchedIndustries(wanted: string[], company: IndustryMatchCompany, verdicts?: IndustryVerdicts): string[] {
  const known = facts(company);
  return wanted.filter((want) => fitFor(want, known, verdicts) === "in");
}

/** Does this company fit any industry they want? */
export function companyInIndustries(wanted: string[], company: IndustryMatchCompany, verdicts?: IndustryVerdicts): boolean {
  return matchedIndustries(wanted, company, verdicts).length > 0;
}

/**
 * In when it fits any wanted industry; out only when every want could be checked and none fit;
 * unknown when some want can't be checked from what the company has.
 */
export function companyIndustryFit(
  wanted: string[],
  company: IndustryMatchCompany,
  verdicts?: IndustryVerdicts
): IndustryWantFit {
  const known = facts(company);
  const fits = wanted.map((want) => fitFor(want, known, verdicts));
  if (fits.includes("in")) return "in";
  return fits.includes("unknown") ? "unknown" : "out";
}
