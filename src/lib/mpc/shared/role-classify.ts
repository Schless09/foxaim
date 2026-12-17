import {
  ROLE_FAMILY_SET,
  type RoleFamily,
  type RoleTrack,
} from "@/lib/mpc/shared/role-families";

/**
 * Bump whenever family rules, normalization, or disambiguation semantics change.
 * Persisted registry attempts use this as their durable backfill cursor.
 */
export const ROLE_CLASSIFIER_VERSION = "2026-11-12.1";

export type RoleClassification = {
  role_family: RoleFamily;
  role_track: RoleTrack;
};

type FamilyRule = {
  family: RoleFamily;
  /** Matched against normalized title. First match wins. */
  patterns: RegExp[];
};

/**
 * Normalize job titles for classification / matching:
 * - lowercase, trim, collapse whitespace
 * - sr / sr. / snr / snr. → senior
 * - strip most punctuation to spaces
 */
export function normalizeTitleForMatch(title: string): string {
  let t = (title || "").toLowerCase().trim();
  t = t.replace(/[|/·•]+/g, " ");
  t = t.replace(/\b(sr|snr)\b\.?/g, "senior");
  t = t.replace(/\bmgr\b\.?/g, "manager");
  // "Sr Dir" / "Dir," abbreviations common in ATS titles
  t = t.replace(/\bdir\b\.?/g, "director");
  t = t.replace(/[^a-z0-9+.#\s]/g, " ");
  t = t.replace(/\s+/g, " ").trim();
  return t;
}

/**
 * Canonicalize "manager of engineering" ↔ "engineering manager" style forms
 * for matching (does not change stored title).
 */
export function canonicalizeRoleOrder(normalized: string): string {
  const m = normalized.match(
    /\b(manager|director|head|vp|vice president)\s+of\s+(.+)$/i
  );
  if (!m) return normalized;
  const role = m[1]!.toLowerCase();
  const rest = m[2]!.trim();
  if (!rest) return normalized;
  return `${rest} ${role}`;
}

/** Titles used for rule matching (normalized + of-X reordered). */
export function titleMatchForms(title: string): string[] {
  const n = normalizeTitleForMatch(title);
  const c = canonicalizeRoleOrder(n);
  return n === c ? [n] : [n, c];
}

function anyMatch(forms: string[], re: RegExp): boolean {
  return forms.some((f) => re.test(f));
}

/**
 * Career track from title.
 * Head of → executive; Lead → ic; Director/Sr Director/Manager → manager;
 * VP / C-level → executive.
 *
 * IC exceptions: Product / Project / Program / Account / Customer Success
 * Manager (and common seniority prefixes) are individual-contributor titles
 * despite "Manager". AP/AR Team Lead is a frontline people lead → manager
 * (overrides Lead → ic).
 */
export function classifyRoleTrack(title: string): RoleTrack {
  const forms = titleMatchForms(title);
  const t = forms[0] ?? "";

  if (!t) return "unknown";

  // Executive signals (before manager — "VP" / "Head of" / C-suite)
  if (
    anyMatch(
      forms,
      /\b(chief\s+\w+\s+officer|ceo|cto|cfo|coo|cio|cmo|cpo|ciso|president)\b/
    ) ||
    anyMatch(forms, /\b(svp|evp|vp|vice\s+president)\b/) ||
    anyMatch(forms, /\bhead\s+of\b/) ||
    anyMatch(forms, /\bmanaging\s+director\b/)
  ) {
    return "executive";
  }

  // AP / AR team leads are people-leads (before generic Lead → ic)
  if (
    anyMatch(
      forms,
      /\b(ap|ar|accounts?\s+payable|accounts?\s+receivable)\s+team\s+lead(er)?s?\b/
    ) ||
    anyMatch(forms, /\b(ap|ar)\s+lead(er)?s?\b/)
  ) {
    return "manager";
  }

  // People-manager band (includes Director / Sr Director)
  if (
    anyMatch(
      forms,
      /\b(senior\s+)?(manager|director|supervisor|superintendent)\b/
    ) ||
    anyMatch(forms, /\b(general\s+manager|store\s+manager|assistant\s+manager)\b/)
  ) {
    // IC role titles that contain "Manager" but are not people-managers.
    if (
      anyMatch(
        forms,
        /\b((associate|senior|staff|principal|group|lead|technical)\s+)*(product|project|program|account)\s+managers?\b/
      ) ||
      anyMatch(
        forms,
        /\b((associate|senior|staff|principal|group|lead)\s+)*customer\s+success\s+managers?\b/
      )
    ) {
      return "ic";
    }
    return "manager";
  }

  // Explicit Lead → IC (Tech Lead, Team Lead, Engineering Lead)
  if (anyMatch(forms, /\blead\b/)) {
    return "ic";
  }

  return "ic";
}

/**
 * Family rules — most specific first. Prefer unknown over a wrong adjacent family.
 */
const FAMILY_RULES: FamilyRule[] = [
  // --- High-signal tech specialties ---
  {
    family: "quant_research",
    patterns: [
      /\bquant(itative)?\s+(research(er)?|analyst|developer|engineer|strategist|trader)\b/,
      /\bquant(itative)?\s+software\s+engineer\b/,
      /\bquantitative\s+research\b/,
      /\bsystematic\s+(developer|trader|researcher|engineer)\b/,
      /\b(rates?\s+)?xva\s+quant\b/,
      // Trailing desk "Quant" (Rates Quant, XVA Quant) — not quantity/quantum
      /\b(rates?|xva|equity|credit|fx|options?|vol(atility)?|desk)\s+quant\b/,
      /\bquant\s*[,\-/)]/,
    ],
  },
  {
    family: "blockchain_web3",
    patterns: [
      /\bsmart\s+contract\b/,
      /\bblockchain\b/,
      /\bsolidity\b/,
      /\bweb3\b/,
      /\bethereum\b/,
      /\bdefi\b/,
    ],
  },
  {
    family: "forward_deployed_eng",
    patterns: [/\bforward\s+deployed\b/, /\bdeployment\s+engineer\b/],
  },
  {
    family: "sales_engineering",
    patterns: [
      /\bsales\s+engineer\b/,
      /\bsolutions?\s+engineer\b/,
      /\bpre[-\s]?sales\s+engineer\b/,
      /\bsolutions?\s+consultant\b/,
    ],
  },
  {
    family: "solutions_architecture",
    patterns: [
      /\bsolutions?\s+architect\b/,
      /\benterprise\s+architect\b/,
      /\bcloud\s+architect\b/,
      /\bsoftware\s+architect\b/,
      /\bapplication\s+architect\b/,
      /\b(data|databricks)\s+architect\b/,
    ],
  },
  {
    family: "devops_sre",
    patterns: [
      /\bdevops\b/,
      /\bsite\s+reliability\b/,
      /\b\bsre\b/,
      /\breliability\s+engineer\b/,
    ],
  },
  {
    family: "platform_infrastructure",
    patterns: [
      /\bplatform\s+engineer(ing)?\b/,
      /\binfrastructure\s+engineer(ing)?\b/,
      /\bcloud\s+(engineer|infrastructure|platform)\b/,
      /\binfra\s+engineer\b/,
    ],
  },
  {
    family: "security_grc",
    patterns: [
      /\bgrc\b/,
      /\bgovernance[,\s]+risk\b/,
      /\bsoc\s+analyst\b/,
      /\bsecurity\s+operations\s+(center|analyst|specialist)\b/,
      /\bidentity\s+(and\s+access|access\s+management)\b/,
      /\biam\s+(analyst|engineer|specialist|administrator)\b/,
      /\binfosec\s+(analyst|specialist|manager)\b/,
      /\binformation\s+security\s+(analyst|specialist|officer|manager)\b/,
      /\bsecurity\s+analyst\b/,
      /\bsecurity\s+specialist\b/,
      /\bcybersecurity\s+analyst\b/,
      /\bsecurity\s+compliance\b/,
    ],
  },
  {
    family: "security_engineering",
    patterns: [
      /\b(application\s+)?security\s+engineer\b/,
      /\bappsec\b/,
      /\bcybersecurity\s+engineer\b/,
      /\binfosec\s+engineer\b/,
      /\bsecurity\s+architect\b/,
    ],
  },
  {
    family: "qa_test_engineering",
    patterns: [
      /\b\bsdet\b/,
      /\bqa\s+engineer\b/,
      /\bsoftware\s+qa\b/,
      /\bsoftware\s+quality\s+(engineer|specialist|analyst|manager)\b/,
      /\bsoftware\s+test\s+engineer\b/,
      /\btest\s+automation\s+engineer\b/,
      /\bautomation\s+test\s+engineer\b/,
      // Bare "Quality Assurance Engineer" defaults to software QA; a hardware /
      // plant / service qualifier ("Service Quality Assurance Engineer") falls
      // through to quality_manufacturing_eng below.
      /(?<!\b(?:service|supplier|manufacturing|production|product|hardware|field|plant|process|construction|site|project|food|clinical|pharmaceutical|pharma|device|aerospace|mechanical|electrical|welding|customer|vendor)\s+)quality\s+assurance\s+engineer\b/,
    ],
  },
  {
    family: "data_engineering",
    patterns: [
      /\bdata\s+engineer\b/,
      /\banalytics\s+engineer\b/,
      /\betl\s+(developer|engineer)\b/,
      /\bsql\s+server\s+(dba|administrator|developer|engineer|database)\b/,
      /\b(database|dba)\b.*\bsql\s+server\b/,
      /\bsql\s+server\b.*\b(database|dba|administrator|developer|engineer)\b/,
    ],
  },
  {
    family: "mlops",
    patterns: [
      /\bmlops\b/,
      /\bml\s+ops\b/,
      /\bml\s+infrastructure\b/,
    ],
  },
  {
    family: "ml_engineering",
    patterns: [
      /\bmachine\s+learning\b/,
      /\b\bml\s+engineer\b/,
      /\bai\s+engineer\b/,
      /\bai\s+integration\b/,
      /\bapplied\s+ai\b/,
      /\bgenerative\s+ai\b/,
      /\bgen\s*ai\b/,
      /\bdeep\s+learning\b/,
      /\b(ml|ai|machine\s+learning|deep\s+learning|computational)\b.*\bresearch\s+scientist\b/,
      /\bresearch\s+scientist\b.*\b(ml|ai|machine\s+learning|deep\s+learning|computational)\b/,
      /\bresearch\s+engineer\b/,
      /\bai\s+researcher\b/,
      // AI / ML leadership (Head/VP/Director of AI)
      /\b(head|vp|vice\s+president|director|senior\s+director)\s+of\s+(ai|machine\s+learning|ml)\b/,
      /\b(ai|machine\s+learning|ml)\s+(head|vp|vice\s+president|director)\b/,
      /\bhead\s+of\s+ai\b/,
      /\bvp\s+of\s+ai\b/,
    ],
  },
  {
    family: "bioinformatics",
    patterns: [
      /\bbioinformatics\b/,
      /\bcomputational\s+biolog/,
      /\bbiostatistician\b/,
      /\bbiostatistics\b/,
    ],
  },
  {
    family: "data_science",
    patterns: [
      /\bdata\s+scientist\b/,
      /\bapplied\s+scientist\b/,
    ],
  },
  {
    family: "business_analyst",
    patterns: [/\bbusiness\s+analyst\b/],
  },
  {
    family: "data_analytics",
    patterns: [
      /\bdata\s+analyst\b/,
      /\bbi\s+analyst\b/,
      /\bbusiness\s+intelligence\b/,
      /\banalytics\s+analyst\b/,
    ],
  },
  {
    family: "software_embedded",
    patterns: [/\bembedded\b/, /\bfirmware\b/, /\brobotics\s+controls?\s+engineer\b/],
  },
  {
    family: "software_mobile",
    patterns: [
      /\b(ios|android)\s+(engineer|developer)\b/,
      /\bmobile\s+app\s+(developer|engineer)\b/,
      /\bmobile\s+(engineer|developer)\b/,
      /\breact\s+native\b/,
      /\bflutter\s+(engineer|developer)\b/,
    ],
  },
  {
    family: "software_frontend",
    patterns: [
      /\bfront[-\s]?end\s+(engineer|developer)\b/,
      /\bui\s+engineer\b/,
    ],
  },
  {
    family: "software_backend",
    patterns: [
      /\bback[-\s]?end\s+(engineer|developer)\b/,
      /\bproduct\s+engineer\b.*\bback[-\s]?end\b/,
      /\bback[-\s]?end\b.*\bproduct\s+engineer\b/,
      /\bapi\s+engineer\b/,
      /\bserver[-\s]?side\s+(engineer|developer)\b/,
      /\bback[-\s]?end\s+intern\b/,
    ],
  },
  {
    family: "software_general",
    patterns: [
      /\bfull[-\s]?stack\b/,
      /\bsoftware\s+(engineer|developer|engineering)\b/,
      /\bswe\b/,
      /\bsoftware\s+development\s+engineer\b/,
      /\bchief\s+technology\s+officer\b/,
      /\bcto\b/,
      /\bsoftware\s+integration\s+engineer\b/,
      /\bintegration\s+engineer\b/,
      /\bsoftware\s+development\s+lead\b/,
      /\bsoftware\s+tester\b/,
      // Product Engineer is SWE-shaped (not Product Manager)
      /\bproduct\s+engineer\b/,
      /\bfounding\s+engineer\b/,
      // Language / stack / ATS developers (not "business developer" / "job developer")
      // `.net` / `c#` are non-word-leading — avoid `\b` before the token
      /\b(java|python|golang|typescript|kotlin|scala|rust|php|ruby|node\.?js?)\s+(developer|engineer)\b/,
      // Words may sit between the language and the role ("Python Data Scraping Engineer").
      /\b(java|python|golang|typescript|kotlin|scala|rust|php|ruby|node\.?js?)\b(?:\s+(?!and\b|or\b|for\b|with\b|of\b)[a-z0-9+#.]+){1,4}\s+(developer|engineer)s?\b/,
      /(?:^|[\s])(?:\.net|c#)\s+(developer|engineer)\b/,
      // Angular/React/Vue (+ optional stack tag) Engineer — "Senior Angular/NodeJS Engineer"
      /\b(angular|react|vue\.?js?)(\s+\w+)?\s+(developer|engineer)\b/,
      /\b(web|application|applications?|cloud|mobile\s+application|ai|algorithm|mainframe)\s+developer\b/,
      /\b(salesforce|servicenow|sharepoint|power\s+platform|power\s+bi|kofax)\s+developer\b/,
      // Bare "Senior/Lead Developer" after stack rules — still SWE-shaped in Jobo.
      /\b(senior|sr|lead|staff|principal|junior|jr)\s+developer\b/,
      /\bdevice\s+driver\s+(engineer|developer)\b/,
      /\b(kernel|linux)\b.*\bdevice\s+driver\b/,
      /\bdevice\s+driver\b.*\b(engineer|developer|kernel|linux)\b/,
      // Bare Staff/Principal/Distinguished Engineer (tech IC ladder). Skip when a
      // specialty adjective precedes (Civil/Mechanical/Regulatory/… Staff Engineer).
      // MTS / Member of Technical Staff is a fallback after specialty rules (below).
      /(?<!\b(?:civil|mechanical|electrical|electronics|chemical|structural|manufacturing|process|quality|industrial|regulatory)\s+)(?:staff|principal|distinguished)\s+engineer\b/,
      /\b(tech|engineering|software)\s+lead\b/,
      /\blead\s+(software|engineer|developer)\b/,
    ],
  },
  {
    family: "network_systems_eng",
    patterns: [
      /\bnetwork\s+engineer\b/,
      /\bsystems?\s+engineer\b/,
    ],
  },
  {
    family: "it_systems_admin",
    patterns: [
      /\bsystems?\s+administrator\b/,
      /\bsysadmin\b/,
      /\b(windows|linux|unix)\s+(systems?\s+)?administrator\b/,
      /\bsystems?\s+admin\b/,
    ],
  },
  {
    family: "it_support_admin",
    patterns: [
      /\bit\s+support\b/,
      /\bhelp\s+desk\b/,
      /\bdesktop\s+support\b/,
      /\bit\s+(specialist|technician|administrator)\b/,
      /\bdata\s+center\s+(technician|tech|operator|specialist)\b/,
      /\bcritical\s+environment\s+(technician|tech|manager)\b/,
    ],
  },

  // --- Non-software eng / plant ---
  {
    family: "plant_manufacturing_ops",
    patterns: [
      /\bplant\s+(manager|superintendent)\b/,
      /\bplant\s+operations?\b/,
      /\bplant\s+ops\b/,
      /\bplant\s+(operations?\s+|ops\s+)?(manager|superintendent|supervisor)\b/,
      /\bfactory\s+manager\b/,
      /\bproduction\s+(manager|supervisor|superintendent)\b/,
      /\bmanufacturing\s+operations\b/,
      // Manufacturing leadership (VP / Director / Head of Manufacturing)
      /\bmanufacturing\s+(vp|vice\s+president|director|head|manager)\b/,
      /\b(vp|vice\s+president|director|senior\s+director|head)\s+of\s+manufacturing\b/,
      /\bvp\s+of\s+manufacturing\b/,
      /\bsenior\s+director\s+of\s+manufacturing\b/,
    ],
  },
  {
    family: "field_service_eng",
    patterns: [
      /\bfield\s+service\s+engineer\b/,
      /\bfield\s+service\s+manager\b/,
      /\bfield\s+engineer\b/,
      /\bservice\s+engineer\b/,
    ],
  },
  {
    family: "gxp_quality",
    patterns: [
      /\bvalidation\s+(engineer|specialist|analyst|manager)\b/,
      /\bcomputer\s+system[s]?\s+validation\b/,
      /\bcsv\s+(engineer|specialist|analyst|lead)\b/,
      /\bcqv\b/,
      /\bgxp\b/,
      /\bgmp\s+(quality|specialist|analyst|manager|engineer)\b/,
      /\bqc\s+analyst\b/,
      /\bquality\s+control\s+analyst\b/,
      /\bqa\s+specialist\b/,
      /\bquality\s+assurance\s+specialist\b/,
    ],
  },
  {
    family: "quality_manufacturing_eng",
    patterns: [
      /\bsupplier\s+quality\b/,
      /\bquality\s+engineer\b/,
      /\bmanufacturing\s+quality\b/,
      /\bquality\s+(inspector|technician|manager|supervisor|controller)\b/,
      /\bquality\s+assurance\s+(technician|tech|inspector)\b/,
      // Domain-qualified QA engineers skipped by qa_test_engineering above.
      /\bquality\s+assurance\s+engineer\b/,
      /\bquality\s+control\s+(technician|inspector|manager)\b/,
      /\bqc\s+(technician|inspector|manager)\b/,
    ],
  },
  {
    // Before legal / project_program — RA is not counsel or generic PM.
    family: "regulatory_affairs",
    patterns: [
      /\bregulatory\s+affairs\b/,
      /\breg\s+aff\b/,
      /\bregulatory\s+(specialist|manager|director|associate|coordinator|analyst|scientist|officer|lead|engineer)\b/,
      /\bregulatory\s+(principal|staff|distinguished)\s+engineer\b/,
      /\b(principal|staff|distinguished)\s+regulatory\s+engineer\b/,
      /\bregulatory\s+(strategy|operations|submissions?|labeling|labelling)\b/,
      /\bregulatory\s+(program|project)\s+manager\b/,
      /\b(director|vp|vice\s+president|head|senior\s+director|executive\s+director)\s+of\s+regulatory(\s+affairs|\s+strategy)?\b/,
      /\bregulatory\s+compliance\b/,
      /\bclinical\s+quality\s+compliance\b/,
      /\bquality\s+compliance\s+(manager|specialist|officer|lead|director)\b/,
      /\b(mdr|ivdr)\s+regulatory\b/,
      /\bfda\s+regulatory\b/,
      /\bregulatory\s+and\s+start-?up\b/,
    ],
  },
  {
    family: "bioprocess",
    patterns: [
      /\bbioprocess\b/,
      /\bupstream\s+(process|manufacturing|scientist|engineer)\b/,
      /\bdownstream\s+(process|manufacturing|scientist|engineer|purification)\b/,
      /\bcell\s+culture\b/,
      /\bfermentation\s+(scientist|engineer|specialist)\b/,
    ],
  },
  {
    family: "chemical_engineering",
    patterns: [
      /\bchemical\s+engineer\b/,
      /\bchem\s*e\b/,
      /\bchemical\s+process\s+engineer\b/,
      /\bprocess\s+chemical\s+engineer\b/,
    ],
  },
  {
    family: "controls_automation",
    patterns: [
      /\bcontrols?\s+engineer\b/,
      /\bautomation\s+engineer\b/,
      /\bplc\s+(programmer|engineer|technician|tech)\b/,
      /\bscada\s+(engineer|technician|tech|programmer)\b/,
      /\binstrumentation\s+(and\s+)?controls?\b/,
      /\bi\s*&\s*c\s+engineer\b/,
      /\bcontrols\s+technician\b/,
      /\bindustrial\s+automation\b/,
    ],
  },
  {
    family: "manufacturing_process_eng",
    patterns: [
      /\bmanufacturing\s+engineer\b/,
      /\bprocess\s+engineer\b/,
      /\bindustrial\s+engineer\b/,
      /\bcontinuous\s+improvement\s+(manager|leader|engineer|specialist|director)\b/,
      /\btpm\s+continuous\s+improvement\b/,
    ],
  },
  {
    family: "petroleum_engineering",
    patterns: [
      /\bpetroleum\s+engineer\b/,
      /\breservoir\s+engineer\b/,
      /\bdrilling\s+engineer\b/,
      /\bcompletion\s+engineer\b/,
      /\bwells?\s+engineer\b/,
      /\bcompletions?\s+engineer\b/,
      /\bsubsurface\s+engineer\b/,
      /\bmud\s+engineer\b/,
      /\bdrilling\s+fluids\s+engineer\b/,
      /\bpetrophysicist\b/,
    ],
  },
  {
    family: "mechanical_engineering",
    patterns: [
      /\bmechanical\s+(engineer|design)\b/,
      /\bmechanical\s+robotics\s+engineer\b/,
      /\bmech\s+design\b/,
      /\bmarine\s+engineer\b/,
      /\bnaval\s+engineer\b/,
      /\bfire\s+protection\s+engineer\b/,
    ],
  },
  {
    family: "electrical_engineering",
    patterns: [
      /\belectrical\s+engineer\b/,
      /\belectronics\s+engineer\b/,
      /\btraffic\s+signal\s+(designer|engineer|technician|tech)\b/,
    ],
  },
  {
    family: "civil_structural_eng",
    patterns: [
      /\bcivil\s+engineer\b/,
      /\bcivil\s+project\s+engineer\b/,
      /\bcivil\s+staff\s+engineer\b/,
      /\bstructural\s+engineer\b/,
      /\bgeotechnical\s+engineer\b/,
      // Subsurface Utility Engineering / survey CAD production
      /\bsue\s+cad\b/,
      /\bsurvey\s+cad\b/,
      /\bsurvey\s+(crew|party)\s+chief\b/,
      /\b(town|city|urban|regional)\s+planner\b/,
    ],
  },
  {
    family: "interior_design",
    patterns: [
      /\binterior\s+(?:project\s+)?designer\b/,
      /\binterior\s+design\b/,
    ],
  },
  {
    // Built-environment architecture (not software/solutions architects).
    family: "architecture",
    patterns: [
      /\bproject\s+architect\b/,
      /\barchitectural\s+(?:project\s+)?designer\b/,
      /\blandscape\s+architect\b/,
      /\bdesign\s+architect\b/,
      /\bstudio\s+architect\b/,
      /\barchitect(?:ural)?\s+designer\b/,
      /\barchitect[,/]\s*designer\b/,
      /\b(?:junior|intermediate|mid[-\s]?level|senior|sr\.?|staff|principal|associate|licensed|registered|residential|commercial|healthcare)\s+architect\b/,
      /\barchitect\s+(?:i{1,3}|iv|v)\b/,
      // A&D "Project Designer" — exclude MEP/civil production titles separately below.
      /\bproject\s+designer\b/,
    ],
  },

  // --- Product / design / delivery ---
  {
    family: "product_management",
    patterns: [
      /\bproduct\s+manager\b/,
      /\bproduct\s+owner\b/,
      /\bgroup\s+product\s+manager\b/,
      /\b\bgpm\b/,
    ],
  },
  {
    family: "design_ux",
    patterns: [
      /\b(product|ux|ui)\s+designer\b/,
      /\bux\s+research(er)?\b/,
      /\buser\s+experience\s+research(er)?\b/,
    ],
  },
  {
    family: "design_graphic",
    patterns: [
      /\bgraphic\s+designers?\b/,
      /\bgraphics\s+designers?\b/,
      /\bphotographers?\b/,
      /\bart\s+director\b/,
      /\bcreative\s+director\b/,
    ],
  },
  {
    // Industry 4.0 / MES / smart-manufacturing transformation leaders (before generic PM).
    family: "digital_transformation",
    patterns: [
      /\bdigital\s+transformation\b/,
      /\bindustry\s*4\.0\b/,
      /\bsmart\s+manufacturing\b/,
      /\bdigital\s+manufacturing\b/,
    ],
  },
  {
    family: "technical_program_mgmt",
    patterns: [/\btechnical\s+program\s+manager\b/],
  },
  {
    family: "project_coordination",
    patterns: [
      /\bproject\s+coordinator\b/,
      /\bprogram\s+coordinator\b/,
    ],
  },
  {
    family: "project_program_mgmt",
    patterns: [
      /\bproject\s+manager\b/,
      /\bprogram\s+manager\b/,
      /\bscrum\s+master\b/,
      /\bchief\s+of\s+staff\b/,
    ],
  },
  {
    family: "technical_writing",
    patterns: [/\btechnical\s+writer\b/, /\bdocumentation\s+(engineer|writer)\b/],
  },
  {
    family: "content_communications",
    patterns: [
      /\bcopywriter\b/,
      /\bcontent\s+(writer|marketer|marketing|strategist|editor|coordinator|creator)s?\b/,
      /\b\beditor\b/,
    ],
  },

  // --- GTM / corp ---
  {
    // Before marketing so "GTM Engineer, Marketing" stays gtm_engineering.
    family: "gtm_engineering",
    patterns: [
      /\bgo[-\s]?to[-\s]?market\s+engineer(ing)?\b/,
      /\bgtm\s+engineer(ing)?\b/,
      /\bgo[-\s]?to[-\s]?market\s+specialist\b/,
      /\bgtm\s+specialist\b/,
    ],
  },
  {
    family: "revops",
    patterns: [
      /\brevenue\s+operations\b/,
      /\brevops\b/,
      /\bsales\s+operations\b/,
      /\bsales\s+ops\b/,
    ],
  },
  {
    family: "marketing_operations",
    patterns: [/\bmarketing\s+operations\b/],
  },
  {
    family: "bizops",
    patterns: [/\bbizops\b/, /\bbusiness\s+operations\b/],
  },
  {
    family: "business_development",
    patterns: [
      /\bbusiness\s+development\b/,
      /\bpartnerships?\s+manager\b/,
      /\bpartner\s+manager\b/,
      /\b\bbd\s+manager\b/,
    ],
  },
  {
    family: "implementation_services",
    patterns: [
      /\bimplementation\s+(consultant|specialist|manager|analyst|lead)\b/,
      /\bprofessional\s+services\s+(consultant|manager|specialist|lead)\b/,
      /\bcustomer\s+implementation\b/,
    ],
  },
  {
    family: "customer_success",
    patterns: [
      /\bcustomer\s+success\b/,
      /\bclient\s+success\b/,
      /\bclient\s+service\s+manager\b/,
      /\bonboarding\s+(specialist|manager)\b/,
      /\bdeveloper\s+experience\s+engineer\b/,
      /\bdev(?:eloper)?\s+experience\s+(engineer|lead|manager)\b/,
    ],
  },
  {
    family: "technical_support",
    patterns: [
      /\btechnical\s+support\b/,
      /\bapplication\s+support\b/,
      /\bsupport\s+engineer\b/,
      /\b(l|level|tier)\s*[23]\s+support\b/,
    ],
  },
  {
    family: "customer_support",
    patterns: [
      /\bcustomer\s+service\b/,
      /\bcustomer\s+support\b/,
      /\bcustomer\s+care\b/,
      /\bsupport\s+(agent|specialist|representative)\b/,
      /\bcall\s+center\b/,
      /\bcsr\b/,
      /\bpatient\s+service[s]?\s+representative\b/,
      /\bpatient\s+care\s+coordinator\b/,
      /\bpatient\s+services?\s+representative\b/,
      /\bpatient\s+coordinator\b/,
      /\bpatient\s+services?\s+specialist\b/,
      /\bmember\s+services?\s+representative\b/,
      /\bmember\s+service\s+(advisor|associate)\b/,
      /\bfamily\s+service\s+advisor\b/,
      /\bwarranty\s+(administrator|specialist|coordinator)\b/,
      /\bcustomer\s+experience\s+(associate|specialist|representative|manager|coordinator)\b/,
      /\bcustomer\s+representative\b/,
      /\bclient\s+services?\s+representative\b/,
    ],
  },
  {
    family: "sales_development",
    patterns: [
      /\bsales\s+development\s+(representative|rep|manager)\b/,
      /\bsales\s+development\b/,
      /\bbdr\b/,
      /\bsdr\b/,
      /\bbusiness\s+development\s+representative\b/,
      /\bmarket\s+development\s+(representative|rep|manager)\b/,
      /\bappointment\s+setter\b/,
    ],
  },
  {
    family: "account_management",
    patterns: [/\baccount\s+manager\b/],
  },
  {
    // Before sales_ae so retail floor titles do not land on quota AE.
    family: "sales_retail",
    patterns: [
      /\bwireless\s+sales\b/,
      /\bcanvassers?\b/,
      /\bbrand\s+ambassador\b/,
      /\bbrand\s+rep(resentative)?\b/,
      /\bsales\s+ambassador\b/,
      /\bretail\s+sales\b/,
      /\bsales\s+clerk\b/,
      // Bare / store Sales Associate — not Inside/Field/Enterprise Sales Associate.
      /(?<!\b(?:inside|outside|enterprise|field)\s+)sales\s+associates?\b/,
      /(?<!\b(?:inside|outside|enterprise|field)\s+)sales\s+assistants?\b(?!\s+managers?\b)/,
    ],
  },
  {
    family: "sales_ae",
    patterns: [
      /\baccount\s+executive\b/,
      /\bsales\s+(representative|rep|person|manager|director|supervisor|consultant|advisor|lead|leader|teammate|professional|coordinator|specialist|trainee|agent)\b/,
      /\bsales\s+account\s+(representative|rep|executive)s?\b/,
      /\bdirector\s+of\s+sales\b/,
      /\bfield\s+sales\b/,
      /\bsales\s+executive\b/,
      /\boutside\s+sales\b/,
      /\binside\s+sales\b/,
      /\bsalesperson\b/,
      /\bterritory\s+(manager|partner)\b/,
      /\bcommunity\s+sales\b/,
    ],
  },
  {
    family: "demand_generation",
    patterns: [
      /\bdemand\s+gen(eration)?\b/,
      /\bgrowth\s+(marketer|marketing|manager)\b/,
      /\bhead\s+of\s+growth\b/,
      /\bseo\s+specialist\b/,
      /\bmedia\s+buyer\b/,
      /\bperformance\s+marketing\b/,
      /\bpaid\s+(media|search|social)\b/,
    ],
  },
  {
    family: "product_marketing",
    patterns: [/\bproduct\s+marketing\b/],
  },
  {
    family: "brand_marketing",
    patterns: [
      /\bbrand\s+manager\b/,
      /\bsocial\s+media\s+(manager|specialist|coordinator|lead|strategist)\b/,
      /\bdeveloper\s+relations\b/,
      /\bevents?\s+(and\s+)?community\s+manager\b/,
    ],
  },
  {
    family: "marketing_general",
    patterns: [/\bmarketing\b/],
  },
  {
    family: "healthcare_admin",
    patterns: [
      /\bmedical\s+billing\b/,
      /\bmedical\s+coder\b/,
      /\bmedical\s+coding\b/,
      /\bhealth\s+information\b/,
      /\bhim\s+(specialist|manager|director|coder|analyst)\b/,
      /\bpractice\s+manager\b/,
      /\bclinic\s+manager\b/,
      /\butilization\s+review\b/,
      /\bmedical\s+records\b/,
      /\bhealthcare\s+administrator\b/,
      /\bpractice\s+administrator\b/,
    ],
  },
  {
    family: "total_rewards",
    patterns: [
      /\bcompensation\s+(analyst|manager|specialist|partner|consultant)\b/,
      /\bbenefits\s+(analyst|manager|specialist|administrator|consultant)\b/,
      /\btotal\s+rewards\b/,
      /\bpayroll\s+(manager|supervisor|lead)\b/,
    ],
  },
  {
    // AP / AR / collections / bookkeeping — before accounting so
    // "Accounts Payable Accountant" lands here, not with Staff/Senior Accountant.
    family: "accounting_operations",
    patterns: [
      /\baccounts?\s+payable\b/,
      /\baccounts?\s+receivable\b/,
      /\ba\s+p\b/, // normalized from A/P
      /\ba\s+r\b/, // normalized from A/R
      /\bap\s+(specialist|clerk|coordinator|analyst|associate|manager|accountant|lead)\b/,
      /\bar\s+(specialist|clerk|coordinator|analyst|associate|manager|accountant|lead)\b/,
      /\b(ap|ar|accounts?\s+payable|accounts?\s+receivable)\s+team\s+lead(er)?s?\b/,
      /\bcollections?\s+(specialist|agent|analyst|associate|coordinator|manager|representative|rep)\b/,
      /\b(debt|account)\s+collections?\b/,
      /\bbookkeep(er|ing)\b/,
      /\bpayroll\s+(specialist|clerk|coordinator|administrator|analyst|associate)\b/,
      /\bbilling\s+(specialist|clerk|coordinator|analyst|associate)\b/,
      /\baccounting\s+clerk\b/,
    ],
  },
  {
    family: "tax",
    patterns: [
      /\btax\s+(preparer|manager|accountant|associate|specialist|analyst|director|senior|staff)\b/,
      /\btax\s+counsel\b/,
    ],
  },
  {
    family: "accounting",
    patterns: [
      /\baccountant\b/,
      /\brevenue\s+accountant\b/,
      /\brevenue\s+recognition\b/,
      /\btechnical\s+accounting\b/,
      // Finance controllers only — bare "controller" also matches Logistics /
      // Inventory / Air Traffic / Night-adjacent titles.
      /\b(assistant\s+|associate\s+)?(corporate|financial|accounting|plant|division|divisional|group|regional|entity|site|commercial|cost|business\s+unit|bu)\s+controller\b/,
      /\bcomptroller\b/,
      /^(senior\s+|assistant\s+|associate\s+|interim\s+|fractional\s+)?controller$/,
      /\bfractional\s+controller\b/,
      /\bsec\s+reporting\b/,
      // Financial / internal audit — not hotel Night Auditor, etc.
      /\b(internal|external|staff|it|sox|financial|compliance)\s+auditor\b/,
      /^(senior\s+|staff\s+|lead\s+|it\s+|sox\s+)?auditor$/,
      // Exclude hotel "Night Audit Manager" (handled in hospitality_food).
      /(?<!night\s)\baudit\s+(manager|director|associate|analyst|specialist|coordinator|senior|lead)\b/,
      /(?<!night\s)\binternal\s+audit\b/,
      /\bstaff\s+accountant\b/,
      /\baccounting\s+(manager|director|specialist|coordinator|supervisor|lead)\b/,
    ],
  },
  {
    family: "finance",
    patterns: [
      /\bfp&a\b/,
      /\bfp\s+a\b/, // normalized from FP&A
      /\bfpa\b/,
      /\bfinancial\s+analyst\b/,
      /\bfinance\s+(manager|director|analyst|coordinator|specialist)\b/,
      /^(fractional\s+|interim\s+)?(assistant\s+vice\s+president|associate\s+vice\s+president|executive\s+vice\s+president|senior\s+vice\s+president|vice\s+president|avp|evp|svp|vp|head|assistant\s+director|associate\s+director|executive\s+director|senior\s+director|director)\s+(of\s+)?(global\s+|corporate\s+|regional\s+)?finance\b/,
      /\b(treasurer|treasury(\s+(analyst|manager|director|specialist))?)\b/,
      /\bchief\s+financial\s+officer\b/,
      /\bcfo\b/,
    ],
  },
  {
    family: "staffing_agency_recruiter",
    patterns: [
      /\bstaffing\s+agency\s+recruiter\b/,
      /\bstaffing\s+recruiter\b/,
      /\bagency\s+recruiter\b/,
      /\bstaffing\s+(specialist|consultant|coordinator|manager|director|partner)\b/,
      /\brecruit(?:ing|ment)\s+consultant\b/,
      /\btechnical\s+staffing\b/,
      /\bit\s+staffing\b/,
      /\bstaffing\s+agency\b/,
      /\brecruitment\s+agency\b/,
      /\brpo\s+recruiter\b/,
      /\bcontingent\s+(workforce\s+)?recruiter\b/,
      /\bcontract\s+staffing\b/,
      /\bstaffing\s+firm\b/,
      /\brecruiting\s+agency\b/,
    ],
  },
  {
    family: "talent_acquisition",
    patterns: [
      /\brecruiter\b/,
      /\btalent\s+acquisition\b/,
      /\bsourcer\b/,
    ],
  },
  {
    family: "hr_business_partner",
    patterns: [/\bhr\s+business\s+partner\b/, /\b\bhrbp\b/],
  },
  {
    family: "hr_operations",
    patterns: [
      /\bhr\s+(coordinator|assistant|clerk|administrator)\b/,
      /\bhuman\s+resources\s+(coordinator|assistant|clerk)\b/,
    ],
  },
  {
    family: "people_operations",
    patterns: [
      /\bpeople\s+operations\b/,
      /\bhr\s+operations\b/,
      /\bhuman\s+resources\b/,
      /\bhr\s+(manager|generalist|specialist|director)\b/,
      /\bpeople\s+(ops|partner|manager|experience)\b/,
      // L&D — "Training and Development Manager" is HR, not an engineering manager.
      /\b(training|learning|talent|organi[sz]ational|leadership|people|employee|workforce|staff|professional|career)\s+(and\s+)?development\b/,
    ],
  },
  {
    family: "legal",
    patterns: [
      /\b(corporate\s+)?counsel\b/,
      /\battorney\b/,
      /\blawyer\b/,
      /\bprivacy\s+counsel\b/,
    ],
  },
  {
    family: "legal_ops",
    patterns: [/\bparalegal\b/, /\blegal\s+assistant\b/, /\blegal\s+operations\b/],
  },
  {
    family: "compliance",
    patterns: [/\bcompliance\s+(analyst|officer|manager)\b/],
  },
  {
    family: "procurement",
    patterns: [
      /\bprocurement\b/,
      /\bpurchasing\b/,
      /\b(strategic\s+)?sourcing\s+(manager|lead|director|specialist|analyst)\b/,
      /\b(manager|director|mgr|lead)\s+(of\s+)?(strategic\s+)?sourcing\b/,
      /\bcategory\s+(manager|lead|director)\b/,
      /\b(?<!media\s)(senior\s+|strategic\s+|commodity\s+|category\s+)?buyer\b/,
    ],
  },
  {
    family: "supply_chain",
    patterns: [
      /\bsupply\s+chain\b/,
      /\blogistics\s+(coordinator|manager|analyst|controller|technician|tech)\b/,
      /\b(inventory|production|materials?|warehouse|fleet)\s+controller\b/,
      /\bdispatcher\b/,
      /\bdemand\s+planner\b/,
      /\bmaterials?\s+manager\b/,
    ],
  },
  {
    family: "operations",
    patterns: [
      /\boperations\s+(manager|analyst|coordinator|supervisor|director|vp|head)\b/,
      /\b(director|senior\s+director|vp|vice\s+president|head)\s+of\s+operations\b/,
      /\bvp\s+operations\b/,
      /\bvice\s+president\s+of\s+operations\b/,
      /\bchief\s+operating\s+officer\b/,
      /\bcoo\b/,
      /\bops\s+manager\b/,
      /\btravel\s+operations\b/,
    ],
  },
  {
    family: "insurance_underwriting",
    patterns: [/\bunderwriter\b/],
  },
  {
    family: "actuarial",
    patterns: [/\bactuary\b/, /\bactuarial\b/],
  },
  {
    family: "insurance_claims",
    patterns: [
      /\bclaims\s+(adjuster|examiner|specialist)\b/,
      /\b(public\s+)?insurance\s+adjuster\b/,
    ],
  },
  {
    family: "insurance_distribution",
    patterns: [
      /\binsurance\s+(agent|broker|producer|specialist)\b/,
      /\blife\s+insurance\b/,
      /\bagency\s+(leader|leadership)\b/,
      /\bclient\s+benefits?\s+(advisor|representative|specialist)\b/,
      /\bbenefits?\s+services?\s+(representative|advisor|specialist)\b/,
    ],
  },
  {
    family: "lending",
    patterns: [
      /\bloan\s+officer\b/,
      /\bmortgage\b/,
      /\bcommercial\s+lender\b/,
      /\bloan\s+processor\b/,
    ],
  },
  {
    family: "wealth_advisory",
    patterns: [
      /\bfinancial\s+(services\s+representative|services\s+professional|consultant|advisor|planner|representative|professional)\b/,
      /\bfinancial\s+solutions\s+advisor\b/,
    ],
  },
  {
    family: "credit_treasury",
    patterns: [/\bcredit\s+analyst\b/],
  },
  {
    family: "banking_retail",
    patterns: [
      /\bbank\s+teller\b/,
      /\bteller\b/,
      /\bpersonal\s+banker\b/,
      /\brelationship\s+banker\b/,
      /\buniversal\s+banker\b/,
      /\bbanker\b/,
      /\bbanking\s+associate\b/,
      /\bbranch\s+manager\b/,
      // Retail-bank "Client (Relationship) Consultant" (US Bank / Fifth Third banker titles)
      /\bclient\s+relationship\s+consultant\b/,
      /\bclient\s+consultant\b/,
    ],
  },
  {
    family: "real_estate",
    patterns: [
      /\bproperty\s+manager\b/,
      /\bcommunity\s+manager\b/,
      /\bleasing\s+(agent|consultant|manager)\b/,
      /\breal\s+estate\b/,
    ],
  },
  {
    family: "sustainability_esg",
    patterns: [
      /\bsustainability\s+(manager|analyst|specialist|director|coordinator|lead)\b/,
      /\besg\s+(manager|analyst|specialist|director|lead|coordinator)\b/,
      /\benvironmental\s+social\s+governance\b/,
    ],
  },
  {
    family: "ehs_safety",
    patterns: [
      /\b\behs\b/,
      /\bhse\b/,
      /\benvironmental\s+health\b/,
      // "Health, Safety & Environmental" → "health safety environmental" after normalize
      /\bhealth\s+safety\s+(?:and\s+)?environmental\b/,
      // "Health, Safety and Environment Coordinator" → "health safety and environment …"
      /\bhealth\s+safety\s+(?:and\s+)?environment\b/,
      /\bsafety\s+(manager|specialist|coordinator|engineer)\b/,
    ],
  },
  {
    family: "admin_office",
    patterns: [
      /\badministrative\s+assistant\b/,
      /\badministrative\s+coordinator\b/,
      /\bexecutive\s+assistant\b/,
      // Hospital / clinic unit clerical
      /\bunit\s+secretary\b/,
      /\breceptionist\b/,
      /\boffice\s+manager\b/,
      /\boffice\s+(assistant|coordinator|admin(istrator)?)\b/,
      /\bdata\s+entry\b/,
      /\bfront\s+desk\s+(agent|coordinator|associate)\b/,
      /\bmedical\s+front\s+desk\b/,
      /\bfront\s+office\s+assistant\b/,
      /\bscheduling\s+coordinator\b/,
      /\bvirtual\s+assistant\b/,
    ],
  },

  // --- Healthcare ---
  // licensed providers + caregiving before broad nursing so NP / CNA / nurse aide
  // are not swallowed by `\bnurse\b`.
  {
    family: "pharmacy",
    patterns: [
      /\bpharmacist\b/,
      /\bpharmacy\s+intern\b/,
      /\bpharmacy\s+manager\b/,
      /\bpharmacy\s+clerk\b/,
      /\bpharmacy\s+technician\b/,
    ],
  },
  {
    family: "advanced_practice",
    patterns: [
      /\bnurse\s+practitioner\b/,
      /\bnp\b/,
      /\bphysician\s+assistant\b/,
      /\bpa[-\s]c\b/,
      /\badvanced\s+practice\s+provider\b/,
    ],
  },
  {
    family: "physicians",
    patterns: [
      /\bphysician\b/,
      /\bpsychiatrist\b/,
      /\bsurgeon\b/,
    ],
  },
  {
    family: "dental_providers",
    patterns: [/\bdentist\b/],
  },
  {
    family: "pre_hospital",
    patterns: [
      /\bparamedic\b/,
      /\bemergency\s+medical\s+technician\b/,
      /\bemt\b/,
    ],
  },
  {
    family: "clinical_other",
    patterns: [/\bchiropractor\b/, /\boptometrist\b/],
  },
  {
    family: "healthcare_caregiving",
    patterns: [
      /\bcna\b/,
      /\bcertified\s+nurs(e|ing)\s+(aide|assistant)\b/,
      /\bcertified\s+nursing\s+assistant\b/,
      /\bnursing\s+assistant\b/,
      /\bnurse\s+(aide|assistant)\b/,
      /\bcaregiver\b/,
      /\bcare\s+partner\b/,
      /\bhome\s+health\s+aide\b/,
      /\bhome\s+care\s+aide\b/,
      /\bdirect\s+support\s+professional\b/,
      /\bdsp\b/,
      /\bpersonal\s+care\s+(aide|assistant)\b/,
      /\bpatient\s+care\s+(assistant|aide)\b/,
      /\bcertified\s+medication\s+aide\b/,
      /\bmedication\s+(technician|aide)\b/,
      /\b(in[-\s]?home\s+)?personal\s+aide\b/,
      /\bpersonal\s+support\s+worker\b/,
      /\bactivit(y|ies)\s+(assistant|aide|coordinator|lead|director|manager)\b/,
      /\blife\s+enrichment\b/,
      /\bmemory\s+care\b/,
      /\bresident\s+assistant\b/,
      /\bresident\s+aide\b/,
      /\bshared\s+living\s+(provider|assistant|aide)\b/,
      // Senior-living "Care Manager" is a caregiver role (Sunrise et al.)
      /\bcare\s+manager\b/,
      /\bhospice\s+aide\b/,
      /\bpatient\s+transporter\b/,
      /\bdirect\s+care\s+worker\b/,
    ],
  },
  {
    family: "behavioral_health",
    patterns: [
      /\bbehavior(al)?\s+(health\s+)?technician\b/,
      /\bmental\s+health\s+technician\b/,
      /\bmental\s+health\s+specialist\b/,
      /\bmental\s+health\s+professional\b/,
      /\bregistered\s+behavior\s+technician\b/,
      /\brbt\b/,
      /\bbcba\b/,
      /\bboard\s+certified\s+behavior\b/,
      /\bbehavior\s+analyst\b/,
      /\bbehavior\s+analysis(\s+practicum)?\b/,
      /\bmental\s+health\s+therapist\b/,
      /\blicensed\s+mental\s+health\s+therapist\b/,
      /\blicensed\s+professional\s+counselor\b/,
      /\bmarriage\s+and\s+family\s+therapist\b/,
      /\blmft\b/,
      /\bapplied\s+behavior\s+analysis\b/,
      /\baba\s+(therapist|technician|student)\b/,
      /\bautism\s+therapist\b/,
      /\bpsychologist\b/,
      /\bneuropsychologist\b/,
      /\bpsychotherapist\b/,
    ],
  },
  {
    family: "medical_affairs",
    patterns: [
      /\bmedical\s+science\s+liaison\b/,
      /\b\bmsl\b/,
      /\bmedical\s+affairs\b/,
    ],
  },
  {
    family: "veterinarian",
    patterns: [
      /\bveterinarian\b/,
      /\bassociate\s+veterinarian\b/,
      /\b\bdvm\b/,
      /\bvmd\b/,
      /\bveterinary\s+(doctor|physician|surgeon)\b/,
      /\brelief\s+veterinarian\b/,
    ],
  },
  {
    family: "veterinary_tech",
    patterns: [
      /\bvet\s+tech/,
      /\bveterinary\s+(technician|technologist|assistant|nurse)\b/,
      /\bkennel\s+(assistant|attendant|tech|technician)\b/,
      /\b(cat|dog|pet)\s+sitter\b/,
      /\bveterinary\b/,
    ],
  },
  {
    family: "allied_therapy",
    patterns: [
      /\bphysical\s+therapist\b/,
      /\bphysical\s+therapy\s+(assistant|aide|technician)\b/,
      /\bdoctor\s+of\s+physical\s+therapy\b/,
      /\bdpt\b/,
      /\bdirector\s+of\s+physical\s+therapy\b/,
      /\bphysical\s+therapy\s+(director|manager|supervisor)\b/,
      /\b(manager|supervisor)\s+of\s+physical\s+therapy\b/,
      /\boccupational\s+therapist\b/,
      /\b(certified\s+)?occupational\s+therapy\s+assistant\b/,
      /\brespiratory\s+therapist\b/,
      /\bspeech\s+(therapist|language\s+pathologist)\b/,
      /\bslp\b/,
      /\bregistered\s+dietitian\b/,
      /\bdietitian\b/,
      /\bmassage\s+therap/,
    ],
  },
  {
    family: "allied_diagnostics",
    patterns: [
      /\bradiolog(y|ist|ic)\b/,
      /\bx[-\s]?ray\s+technolog(ist|y)\b/,
      /\bct\s+technologist\b/,
      /\bmri\s+technologist\b/,
      /\bultrasound\s+technologist\b/,
      /\bsurgical\s+technologist\b/,
      /\bsterile\s+processing\b/,
      /\bphlebotom/,
      /\bmammograph/,
      /\bemergency\s+(department|room)\s+tech(nician)?\b/,
      /\ber\s+tech(nician)?\b/,
    ],
  },
  {
    family: "medical_assisting",
    patterns: [
      /\bmedical\s+assistant\b/,
      /\bdental\s+assistant\b/,
      /\borthodontic\s+assistant\b/,
      /\bdental\s+hygienist\b/,
      /\bpatient\s+care\s+technician\b/,
      /\boptician\b/,
      /\boptometric\s+technician\b/,
      /\bdoctors?(\s+s)?\s+technician\b/,
    ],
  },
  {
    family: "patient_access",
    patterns: [/\bpatient\s+access\s+(representative|specialist|associate)\b/],
  },
  {
    family: "allied_other",
    patterns: [
      /\b(licensed\s+)?esthetician\b/,
      /\bstretch\s+(practitioner|specialist)\b/,
    ],
  },
  {
    family: "nursing_lpn",
    patterns: [
      /\blicensed\s+practical\s+nurse\b/,
      /\blicensed\s+vocational\s+nurse\b/,
      /\blpn\b/,
      /\blvn\b/,
    ],
  },
  {
    family: "nursing",
    patterns: [
      /\bregistered\s+nurse\b/,
      /\brn\b/,
      /\bcharge\s+nurse\b/,
      /\bnurse\s+manager\b/,
      /\bstaff\s+nurse\b/,
      /\bnursing\s+(director|manager|supervisor)\b/,
      /\bdirector\s+of\s+nursing\b/,
      // Senior-living nurse leadership: ADON, Health & Wellness / Wellness Director
      /\badon\b/,
      /\b(health\s+(and\s+)?)?wellness\s+(director|coordinator)\b/,
      // Broad nurse titles (home health, private duty, clinical, bare Nurse).
      // Excludes practitioner / assistant / aide / LPN (handled above).
      /\bnurse(?!\s+(practitioner|assistant|aide))\b/,
    ],
  },
  {
    family: "social_services",
    patterns: [
      /\bsocial\s+worker\b/,
      /\bcase\s+manager\b/,
      /\bcase\s+worker\b/,
      /\bcare\s+coordinator\b/,
      /\b(therapeutic\s+)?youth\s+mentor\b/,
      /\bcommunity\s+health\s+worker\b/,
      /\bprogram\s+advocate\b/,
      /\bpatient\s+(health\s+)?advocate\b/,
    ],
  },

  // --- Trades / facilities / science / education ---
  {
    family: "automotive_service",
    patterns: [
      /\bauto\s+body\b/,
      /\bautomotive\b/,
      /\bservice\s+advisor\b/,
      /\bservice\s+manager\b/,
      /\bparts\s+specialist\b/,
      /\bauto\s+technician\b/,
      /\bcar\s+wash\b/,
      /\bdiesel\s+technician\b/,
      /\blube\s+technician\b/,
      /\btire\s+tech\b/,
      /\btire(\s+(and\s+)?battery)?\s+technician\b/,
      /\bdetailer\b/,
      /\bauto\s+detailer\b/,
      // Bare mechanic ≈ auto shop; keep "Maintenance Mechanic" in skilled_trades.
      /\b(?<!maintenance\s)mechanic\b/,
    ],
  },
  {
    family: "construction_trades",
    patterns: [
      /\bconstruction\b/,
      /\bestimator\b/,
      /\bjourneyman\b/,
      /\bsuperintendent\b/,
      /\bforeman\b/,
      /\bfield\s+inspector\b/,
      /\b(field\s+)?roof\s+inspector\b/,
      /\bheavy\s+equipment\s+operator\b/,
      /\bequipment\s+operator\b/,
      /\bcarpenter\b/,
      /\bpainter\b/,
      /\b(traffic\s+control\s+)?flagger\b/,
      /\bsolar\s+installer\b/,
      /\blaborer\b/,
    ],
  },
  {
    family: "skilled_trades",
    patterns: [
      /\bmaintenance\s+(technician|tech|supervisor|mechanic|worker|assistant|manager|engineer)\b/,
      /\bservice\s+technician\b/,
      /\bfield\s+technician\b/,
      /\binstallation\s+technician\b/,
      /\bhvac\b/,
      /\belectrician\b/,
      /\bplumber\b/,
      /\bwelder\b/,
      /\bmillwright\b/,
      /\bmachine\s+operator\b/,
      /\bcnc\s+(machinist|machining\s+technician)\b/,
      /\bmachinist\b/,
      /\bproduction\s+(operator|associate|worker|technician)\b/,
      /\bmanufacturing\s+associate\b/,
      /\bhandym[ae]n\b/,
      /\balarm\s+(system\s+)?inspector\b/,
      // Oil & gas / plant ops (industry staffing titles)
      /\boil\s+(?:and\s+)?gas\s+(operators?|technicians?|techs?|specialists?)\b/,
      /\boilfield\s+(operators?|technicians?|techs?)\b/,
      /\bpipeline\s+(technicians?|techs?|operators?|specialists?)\b/,
      /\b(?:refinery|plant)\s+operators?\b/,
      /\bmechanical\s+(technicians?|techs?)\b/,
      /\belectrical\s+(technicians?|techs?)\b/,
      /\bhood\s+clean(ing|er)\b/,
      /\bheavy\s+equipment\s+(shop\s+)?technician\b/,
      /\bassembler\b/,
      /\bgeneral\s+laborer\b/,
      /\bdiesel\s+mechanic\b/,
      /\bpest\s+control\b/,
      /\btpm\s+(technician|tech)\b/,
      /\brailcar\s+(repair\s+)?technician\b/,
      /\brestoration\s+(technician|supervisor)\b/,
      /\bmitigation\s+(technician|supervisor)\b/,
      /\bseamstress\b/,
      /\b(underground\s+)?utility\s+locator\b/,
      /\bhvac\s+installer\b/,
      /\bcable\s+installer\b/,
      /\blow\s+voltage(\s+access\s+control)?\s+(technician|tech|installer)\b/,
      /\baccess\s+control\s+(technician|tech|installer)\b/,
      /\b(automatic|garage)\s+door\s+(technician|tech|installer|mechanic)\b/,
    ],
  },
  {
    family: "facilities_janitorial",
    patterns: [
      /\bhousekeeper\b/,
      /\bhousekeeping\b/,
      /\bhouseperson\b/,
      /\bjanitor\b/,
      /\bjanitorial\b/,
      /\bcustodian\b/,
      /\bcleaner\b/,
      /\bfacilities\s+(technician|manager|coordinator)\b/,
      /\benvironmental\s+services\b/,
      /\bgroundskeeper\b/,
      /\bporter\b/,
      /\broom\s+attendant\b/,
      /\blaundry\s+(attendant|aide)\b/,
      /\bfloor\s+technician\b/,
      /\bsanitation\s+(worker|technician|associate|aide|specialist)\b/,
      /\blawn\s+care\b/,
    ],
  },
  {
    family: "physical_security",
    patterns: [
      /\bsecurity\s+(officer|guard)\b/,
      /\bloss\s+prevention\b/,
      /\basset\s+protection\b/,
      /\bunarmed\s+security\b/,
      /\bpolice\s+officer\b/,
      /\bcrossing\s+guard\b/,
    ],
  },
  {
    family: "clinical_research",
    patterns: [
      /\bclinical\s+research\s+(coordinator|associate|manager|nurse)\b/,
      /\bcra\b/,
      /\bcrc\b/,
    ],
  },
  {
    family: "life_science_research",
    patterns: [
      /\bbiologist\b/,
      /\b(molecular|cell|micro|cancer|immuno|protein|assay)\s+(biologist|scientist)\b/,
      /\blife\s+sciences?\b/,
      /\bresearch\s+associate\b/,
      /\bformulation\s+scientist\b/,
    ],
  },
  {
    family: "chemistry_research",
    patterns: [
      /\bchemist\b/,
      /\banalytical\s+(chemist|scientist)\b/,
      /\bmedicinal\s+chemist\b/,
    ],
  },
  {
    family: "lab_operations",
    patterns: [/\blab(oratory)?\s+(technician|tech|scientist|assistant)\b/],
  },
  {
    family: "science_other",
    patterns: [/\bscientist\b/],
  },
  {
    family: "education_training",
    patterns: [
      /\bteacher\b/,
      /\binstructor\b/,
      /\btutor\b/,
      /\bprofessor\b/,
      /\beducator\b/,
      /\bpersonal\s+trainer\b/,
      /\bfitness\s+(coach|trainer|director)\b/,
      /\bexercise\s+specialist\b/,
      /\bgroup\s+fitness\s+trainer\b/,
      /\bathletic\s+trainer\b/,
      /\bspecial\s+education\s+paraprofessional\b/,
      /\bparaprofessional\b/,
      /\bnursing\s+faculty\b/,
      /\blifeguard\b/,
      /\b(private\s+)?(lacrosse|soccer|basketball|baseball|tennis|swim|cheer|cheerleading)\s+coach\b/,
      /\b(youth|preschool)\s+sports?\s+coach\b/,
      /\bsports?\s+coach\b/,
    ],
  },

  // --- High-volume hourly ---
  {
    family: "warehouse_logistics",
    patterns: [
      /\bwarehouse\b/,
      /\border\s+picker\b/,
      /\bpicker\b/,
      /\bpacker\b/,
      /\bforklift\b/,
      /\bmaterial\s+handler\b/,
      /\bnight\s+stocker\b/,
      /\bstock\s+associate\b/,
      /\bstocker\b/,
      /\bshipping\s+(and\s+)?receiving\b/,
      /\bfulfillment\s+(associate|specialist|clerk)\b/,
      // Big-box freight / backroom stocking (Walmart / Sam's / Ross)
      /\bfreight\s+(flow|handler)\b/,
      /\bbackroom\s+associate\b/,
      /\binventory\s+specialist\b/,
    ],
  },
  {
    family: "transportation",
    patterns: [
      /\bdelivery\s+(driver|specialist|expert|associate)\b/,
      /\bcdl\b/,
      /\btruck\s+driver\b/,
      /\bbox\s+truck\b/,
      /\bowner\s+operator\b/,
      /\bcommercial\s+driver\b/,
      /\bcourier\b/,
      /\bdriver\b/,
      /\brail\s+switching\b/,
      /\btransportation\s+(supervisor|manager|coordinator)\b/,
    ],
  },
  {
    family: "hospitality_food",
    patterns: [
      /\bcook\b/,
      /\bline\s+cook\b/,
      /\bsous\s+chef\b/,
      /\bexecutive\s+chef\b/,
      /\bchef\b/,
      /\bpizza\s+maker\b/,
      /\bbaker\b/,
      /\bfood\s+runner\b/,
      /\bserver\b/,
      /\bbartender\b/,
      /\bdishwasher\b/,
      /\bbusser\b/,
      /\bbarista\b/,
      /\brestaurant\b/,
      /\bfood\s+service\b/,
      /\bdeli\s+(clerk|associate)\b/,
      /\bdietary\s+aide\b/,
      /\bhost(?:ess)?\b/,
      /\bkitchen\s+manager\b/,
      /\bkitchen\s+(assistant|aide|staff|hand|porter)s?\b/,
      /\bbar\s+(?:and\s+)?waiting\s+staff\b/,
      /\bwaiting\s+staff\b/,
      /\bback\s+of\s+house\b/,
      /\bnandocas?\b/,
      /\bconcierge\b/,
      /\bguest\s+services?\s+(representative|agent|associate|specialist|supervisor|manager)\b/,
      /\bguest\s+service\s+(representative|agent|associate|specialist|supervisor|manager)\b/,
      // Hotel / venue front desk (exclude medical / legal AI product titles).
      /\b(?<!medical\s)(?<!ai\s+legal\s)front\s+desk(\s+(attendant|clerk|agent|associate|representative|specialist|supervisor|manager|lead))?\b/,
      // Hotel front-desk cash reconciliation — not financial audit.
      /\bnight\s+audit(or|ing)?\b/,
      /\bbreakfast\s+attendant\b/,
      /\bto[-\s]?go\s+specialist\b/,
      /\bcake\s+decorator\b/,
      /\bfroster\b/,
      /\bsandwich\s+artist\b/,
      /\bshift\s+runner\b/,
      // Hotel / banquet kitchen steward (not union/shop steward).
      /\b(?<!union\s)(?<!shop\s)steward\b/,
      /\bevents?\s+(staff|lead|coordinator|manager)\b/,
      /\breservation\s+coordinator\b/,
      /\bbooking\s+coordinator\b/,
      /\btravel\s+agent\b/,
    ],
  },
  {
    family: "retail_store",
    patterns: [
      /\bcashier\b/,
      /\bstore\s+(associate|manager|director|crew|leader|clerk|supervisor)\b/,
      /\bretail\b/,
      /\bmerchandis/,
      /\bsales\s+associate\b/,
      /\bshift\s+(supervisor|lead|leader|manager)\b/,
      /\bassistant\s+store\b/,
      /\bteam\s+member\b/,
      /\bcrew\s+member\b/,
      /\bteam\s+captain\b/,
      /\bassistant\s+manager\b/,
      /\bgeneral\s+manager\b/,
      /\bmanager\s+in\s+training\b/,
      /\bmanager\s+trainee\b/,
      /\bassistant\s+in\s+training\b/,
      /\bfront\s+end\s+(entry|associate)\b/,
      /\bproduce\s+clerk\b/,
      /\bgrocery(\s+\w+){0,3}\s+clerk\b/,
      /\bonline\s+grocery\b/,
      // "Meat Seafood Clerk" / Jobo normalized "Meat and Seafood Clerk"
      /\bmeat(\s+(and\s+)?seafood)?\s+(clerk|cutter|wrapper|manager|associate|lead|leader)\b/,
      /\bmeat\s+and\s+seafood\b/,
      /\bbakery\s+(clerk|manager)\b/,
      /\bcourtesy\s+clerk\b/,
      /\bself\s+storage\b/,
      /\bmobile\s+associate\b/,
      /\bin[-\s]?store\s+shopper\b/,
      /\b(footwear|apparel|golf)\s+(teammate|specialist)\b/,
      /\bspecialist\s+(footwear|golf)\b/,
      /\bteammate\b/,
      /\bkey\s+holder\b/,
      /\bseasonal\s+associate\b/,
      /\bbeauty\s+(consultant|advisor)\b/,
      /\bclub\s+manager\b/,
      /\bdistrict\s+manager\b/,
      /\bstore\s+lead\b/,
      /\bsalon\s+manager\b/,
      /\b(fuel|gas)\s+station\s+attendant\b/,
      /\bfront\s+end(\s*\/\s*|\s+)(asst\s+)?dept\s+leader\b/,
      /\bfront\s+end\s+(entry|associate|leader|clerk)\b/,
      /\basst\s+dept\s+leader\b/,
      /\b(assistant\s+)?department\s+leader\b/,
      /\bdept\s+leader\b/,
      // Big-box floor roles (Sam's / Walmart / carrier kiosks)
      /\bproduct\s+demonstrator\b/,
      /\bpersonal\s+shopper\b/,
      /\bmember\s+specialist\b/,
      /\bwireless\s+specialist\b/,
      /\bselling\s+and\s+support\s+captain\b/,
      /\bloader\s+cart\s+associate\b/,
      /\bcart\s+associate\b/,
      /\bspa\s+associate\b/,
      /\bat\s+your\s+service\s+(center\s+)?associate\b/,
      /\bbudtender\b/,
    ],
  },
];

export function classifyRoleFamily(title: string): RoleFamily {
  const forms = titleMatchForms(title);
  if (!forms[0]) return "unknown";

  // Counsel/attorney wins over "… Regulatory Affairs" in the same title.
  const isLegalCounsel = anyMatch(
    forms,
    /\b(corporate\s+)?counsel\b|\battorney\b|\blawyer\b|\bparalegal\b/
  );

  // "Field Team - Member of Technical Staff" normalizes to contain "team member"
  // and would false-hit retail_store before the MTS ladder fallback.
  const isMtsLadder = anyMatch(
    forms,
    /\bmember\s+of\s+(the\s+)?technical\s+staff\b|\bmts\b/
  );

  // Software/IT "architect" titles must not land in built-environment A&D.
  const isTechArchitectContext = anyMatch(
    forms,
    /\b(software|solutions?|enterprise|cloud|data|security|system|systems|network|application|platform|integration|information|infrastructure|salesforce|mulesoft|aws|azure|gcp|\bsap\b|oracle|devops|sre|mlops|blockchain|smart\s+contract)\b/
  );
  const isClearBuiltEnvironmentAd = anyMatch(
    forms,
    /\b(interior\s+design(?:er)?|architectural\s+design(?:er)?|landscape\s+architect|project\s+architect)\b/
  );
  // MEP / civil production "Project Designer" is not A&D studio design.
  const isMepOrCivilProjectDesigner = anyMatch(
    forms,
    /\b(plumbing|mechanical|electrical|civil|structural|hvac|piping|fire\s+protection|millwork)\b/
  );
  const isNonAutomotiveServiceManager = anyMatch(
    forms,
    /\b(client|food|restaurant|field)\s+service\s+manager\b/
  );
  const isNightAuditor = anyMatch(forms, /\bnight\s+audit(or|ing)?\b/);

  for (const rule of FAMILY_RULES) {
    if (rule.family === "regulatory_affairs" && isLegalCounsel) continue;
    if (rule.family === "retail_store" && isMtsLadder) continue;
    if (rule.family === "automotive_service" && isNonAutomotiveServiceManager) continue;
    if (rule.family === "admin_office" && isNightAuditor) continue;
    if (rule.family === "accounting" && isNightAuditor) continue;
    if (
      (rule.family === "architecture" || rule.family === "interior_design") &&
      isTechArchitectContext &&
      !isClearBuiltEnvironmentAd
    ) {
      continue;
    }
    if (
      (rule.family === "architecture" || rule.family === "interior_design") &&
      isMepOrCivilProjectDesigner &&
      !isClearBuiltEnvironmentAd
    ) {
      continue;
    }
    for (const re of rule.patterns) {
      if (anyMatch(forms, re)) return rule.family;
    }
  }

  // Engineering Manager / Director / VP / Head of Engineering → software_general
  if (
    anyMatch(
      forms,
      /\b(engineering|software)\s+(manager|director|head|vp|vice\s+president)\b/
    ) ||
    // "Development Manager" only counts as software when bare or tech-qualified.
    // "Training and / Product / Fund / Real Estate Development Manager" must not.
    anyMatch(
      forms,
      /(?:^(?:(?:senior|sr|lead|principal|associate|assistant|group|global)\s+)*|\b(?:software|web|applications?|apps?|mobile|games?|firmware|platform|systems?|api|cloud|it|technology|technical|engineering)\s+)development\s+(manager|director|head|vp|vice\s+president)\b/
    ) ||
    anyMatch(
      forms,
      /\b(manager|director|head|vp|vice\s+president)\s+of\s+(engineering|software|development)\b/
    ) ||
    anyMatch(
      forms,
      /\bassociate\s+director[, ]+\s*(software|data)?\s*engineering\b/
    ) ||
    anyMatch(forms, /\bsoftware\s+engineering\b/)
  ) {
    return "software_general";
  }

  // MTS is a ladder label (Google/OpenAI/etc.), not a specialty. Only map to
  // software_general after specialty rules (TPM, electrical, data eng, …) miss.
  if (isMtsLadder) return "software_general";

  return "unknown";
}

const MTS_LADDER_RE =
  /\bmember\s+of\s+(the\s+)?technical\s+staff\b|\bmts\b/i;

/**
 * Single-string input picker for gates that need one title (e.g. leadership JD).
 * Prefers Jobo's normalized_title when present; always keep raw for MTS ladder
 * titles (normalized often drops the ladder / specialty).
 *
 * Family selection across raw vs normalized lives in {@link classifyJobRole}.
 */
export function titleForRoleClassify(
  title: string,
  normalizedTitle?: string | null
): string {
  const raw = (title || "").trim() || "(untitled)";
  if (MTS_LADDER_RE.test(raw)) return raw;
  const n = normalizedTitle?.trim();
  return n || raw;
}

function classifyOneTitle(input: string): RoleClassification {
  const role_track = classifyRoleTrack(input);
  let role_family = classifyRoleFamily(input);
  if (!ROLE_FAMILY_SET.has(role_family)) {
    role_family = "unknown";
  }
  return { role_family, role_track };
}

/**
 * Classify role_family / role_track from title (+ optional Jobo normalized_title).
 *
 * When both forms are present:
 * - If only one side is non-unknown → keep that side (fixes Jobo over-stripping).
 * - If both non-unknown (or both unknown) → prefer normalized (Jobo's cleanup).
 * MTS ladder titles always classify from the raw title.
 */
export function classifyJobRole(
  title: string,
  normalizedTitle?: string | null
): RoleClassification {
  const raw = (title || "").trim() || "(untitled)";
  const fromRaw = classifyOneTitle(raw);

  if (MTS_LADDER_RE.test(raw)) return fromRaw;

  const n = normalizedTitle?.trim();
  if (!n) return fromRaw;

  const fromNorm = classifyOneTitle(n);

  if (fromRaw.role_family === "unknown" && fromNorm.role_family !== "unknown") {
    return fromNorm;
  }
  if (fromNorm.role_family === "unknown" && fromRaw.role_family !== "unknown") {
    return fromRaw;
  }
  return fromNorm;
}

/**
 * Monday unknown-report identity.
 * The registry key is always the raw title. Jobo's rewritten normalized_title
 * is only a classification hint when it names a family the raw title lacks.
 */
export function classifyReportedUnknownTitle(
  sampleRaw: string,
  sampleNormalized?: string | null
): { registryKey: string; classification: RoleClassification } {
  const raw = (sampleRaw || "").trim();
  return {
    registryKey: normalizeTitleForMatch(raw),
    classification: classifyJobRole(raw, sampleNormalized),
  };
}
