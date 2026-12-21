/**
 * Researches the current employers of people in a workspace's Network, with
 * the same company research RecruiterBrain uses (lib/intel/company: stored
 * market data, then a Gemini Google Search, OpenAI as backup). Briefs are
 * saved to company_briefs and shared with Wilbur exactly as in the app, so
 * RecruiterBrain and later runs reuse them. A brief researched in the last 30
 * days is reused, not searched again.
 *
 * Pick people by LinkedIn profile (a CSV with a `linkedin`, `url` or
 * `profile_url` column, or --profiles a,b,c), or take the workspace's whole
 * Network with --network (people whose headline names a company).
 *
 *   node --env-file=.env.production.local --conditions=react-server --import tsx \
 *     scripts/research-companies.ts --workspace Recruitcha --file shortlist.csv [--out briefs.csv]
 *
 * or `npm run companies:research -- --workspace ... --file ...` with the env
 * already set. The env needs the Supabase service-role variables the app uses
 * and GEMINI_API_KEY (or OpenAI drafting). Flags:
 *   --network        every person in the workspace's Network with a company
 *   --limit N        at most N companies (default: all)
 *   --concurrency N  searches at once (default 3; each takes 10 to 40 seconds)
 *   --dry-run        list the companies that would be researched; no searches, no writes
 */
import { readFileSync, writeFileSync } from "node:fs";
import Papa from "papaparse";
import { createAdminClient } from "@/lib/supabase/admin";
import { getCompanyBrief, researchAvailable } from "@/lib/intel/company";
import { employerKey, type Position } from "@/lib/intel/positions";
import { briefLine, type CompanyBrief } from "@/lib/intel/company-brief";
import { usdLabel } from "@/lib/companies/wilbur-share";

const args = process.argv.slice(2);
const arg = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const workspaceArg = arg("--workspace");
const file = arg("--file");
const profilesArg = arg("--profiles");
const wholeNetwork = args.includes("--network");
const dryRun = args.includes("--dry-run");
const limit = Number(arg("--limit")) || Infinity;
const concurrency = Math.max(1, Math.min(Number(arg("--concurrency")) || 3, 10));
const out = arg("--out") ?? `company-briefs-${new Date().toISOString().slice(0, 10)}.csv`;

if (!workspaceArg || (!file && !profilesArg && !wholeNetwork)) {
  console.error(
    "Usage: scripts/research-companies.ts --workspace <name or id> (--file <csv> | --profiles <url,...> | --network) [--limit N] [--concurrency N] [--out <csv>] [--dry-run]",
  );
  process.exit(1);
}

type PersonRow = {
  public_identifier: string | null;
  display_name: string | null;
  title: string | null;
  location: string | null;
  company_name: string | null;
  company_match_name: string | null;
  company_linkedin_key: string | null;
  company_domain: string | null;
};
const COLS = "public_identifier, display_name, title, location, company_name, company_match_name, company_linkedin_key, company_domain";

/** Lowercased public identifier from a LinkedIn profile URL. */
function publicIdentifier(u: string): string | null {
  const m = /linkedin\.com\/in\/([^/?#\s]+)/i.exec(u.trim());
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]).toLowerCase();
  } catch {
    return m[1].toLowerCase();
  }
}

function profilesFromInput(): string[] {
  const urls: string[] = [];
  if (profilesArg) urls.push(...profilesArg.split(","));
  if (file) {
    const { data } = Papa.parse<Record<string, string>>(readFileSync(file, "utf8"), { header: true, skipEmptyLines: true });
    for (const row of data) {
      const u = row.linkedin ?? row.url ?? row.profile_url ?? row.LinkedIn ?? "";
      if (u) urls.push(u);
    }
  }
  const ids = urls.map(publicIdentifier).filter((x): x is string => !!x);
  return [...new Set(ids)];
}

async function workspaceId(): Promise<string> {
  const admin = createAdminClient();
  const isId = /^[0-9a-f-]{36}$/i.test(workspaceArg!);
  const { data, error } = isId
    ? await admin.from("workspaces").select("id, name").eq("id", workspaceArg!)
    : await admin.from("workspaces").select("id, name").ilike("name", workspaceArg!);
  if (error) throw new Error(error.message);
  if (!data?.length) throw new Error(`No workspace named "${workspaceArg}"`);
  if (data.length > 1) throw new Error(`Several workspaces match "${workspaceArg}": pass its id`);
  return data[0].id as string;
}

async function people(ws: string): Promise<PersonRow[]> {
  const admin = createAdminClient();
  const rows: PersonRow[] = [];
  if (wholeNetwork) {
    for (let from = 0; ; from += 1000) {
      const { data, error } = await admin
        .from("network_people")
        .select(COLS)
        .eq("workspace_id", ws)
        .or("company_name.not.is.null,company_match_name.not.is.null")
        .order("provider_id")
        .range(from, from + 999);
      if (error) throw new Error(error.message);
      rows.push(...((data ?? []) as PersonRow[]));
      if (!data || data.length < 1000) break;
    }
    return rows;
  }
  const ids = profilesFromInput();
  if (!ids.length) throw new Error("No LinkedIn profile URLs found in the input");
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await admin.from("network_people").select(COLS).eq("workspace_id", ws).in("public_identifier", ids.slice(i, i + 200));
    if (error) throw new Error(error.message);
    rows.push(...((data ?? []) as PersonRow[]));
  }
  const found = new Set(rows.map((r) => r.public_identifier));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length) console.warn(`Not in this workspace's Network (skipped): ${missing.join(", ")}`);
  return rows;
}

type Job = { key: string; position: Position; domain: string | null; people: string[] };

/** One job per employer, keyed as RecruiterBrain keys briefs (LinkedIn company page, else the name). */
function jobsFor(rows: PersonRow[]): Job[] {
  const jobs = new Map<string, Job>();
  for (const r of rows) {
    const company = r.company_match_name ?? r.company_name;
    if (!company) continue;
    const position: Position = {
      title: r.title,
      company,
      companyKey: r.company_linkedin_key?.toLowerCase() ?? null,
      start: null,
      end: null,
      current: true,
      location: r.location,
      description: null,
    };
    const key = employerKey(position);
    if (!key) continue;
    const who = r.display_name ?? r.public_identifier ?? "?";
    const job = jobs.get(key);
    if (job) job.people.push(who);
    else jobs.set(key, { key, position, domain: r.company_domain, people: [who] });
  }
  return [...jobs.values()];
}

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

function rowOf(job: Job, brief: CompanyBrief | null, note: string): unknown[] {
  const b = brief;
  return [
    job.position.company,
    b?.domain ?? job.domain,
    b?.fundingStage,
    usdLabel(b?.totalFundingUsd),
    b?.lastRound ? [b.lastRound.type, usdLabel(b.lastRound.amountUsd), b.lastRound.date].filter(Boolean).join(" ") : null,
    b?.employeeCount,
    b?.headcountTrend,
    b?.summary,
    b?.news?.slice(0, 2).map((n) => `${n.date ?? ""} ${n.headline}`.trim()).join(" | "),
    b ? briefLine(b, new Date()) : null,
    b?.via,
    note,
    job.people.join("; "),
  ];
}

async function main() {
  if (!dryRun && !researchAvailable()) {
    console.error("No GEMINI_API_KEY (or OpenAI drafting) in the env: only stored data would be used. Set it and run again.");
    process.exit(1);
  }
  const ws = await workspaceId();
  const jobs = jobsFor(await people(ws)).slice(0, limit);
  console.log(`${jobs.length} companies to look up (concurrency ${concurrency})`);
  if (dryRun) {
    for (const j of jobs) console.log(`  ${j.position.company} (${j.key}): ${j.people.join(", ")}`);
    return;
  }

  const header = ["company", "domain", "funding_stage", "total_raised", "last_round", "employees", "headcount_trend", "summary", "recent_news", "brief", "via", "note", "people"];
  const rows: unknown[][] = [];
  let next = 0;
  let done = 0;
  async function worker() {
    while (next < jobs.length) {
      const job = jobs[next++];
      let brief: CompanyBrief | null = null;
      let note = "";
      try {
        const r = await getCompanyBrief({ position: job.position, hints: { domain: job.domain }, research: true });
        brief = r.brief;
        if (!brief) note = "nothing found";
      } catch (e) {
        note = `error: ${(e as Error).message.slice(0, 200)}`;
      }
      rows.push(rowOf(job, brief, note));
      done++;
      console.log(`[${done}/${jobs.length}] ${job.position.company}: ${brief ? briefLine(brief, new Date()) : note}`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
  writeFileSync(out, [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\n") + "\n");
  console.log(`Wrote ${out}`);
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
