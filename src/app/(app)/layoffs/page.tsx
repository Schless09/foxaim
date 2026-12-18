import type { Metadata } from "next";
import Link from "next/link";
import { TrendingDown } from "lucide-react";
import { requirePageContext } from "@/lib/auth/context";
import { EmptyState, PageBody, PageHeader } from "@/components/shell/page";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { groupLayoffs, type LayoffRow } from "@/lib/layoffs/group";
import { LAYOFF_SOURCE_LABEL } from "@/lib/layoffs/types";
import { cn } from "@/lib/utils";

export const metadata: Metadata = { title: "Layoffs" };
const DAY = 86400_000;
const RANGES: Record<string, { label: string; days: number }> = {
  "30d": { label: "30 days", days: 30 },
  "90d": { label: "90 days", days: 90 },
  "180d": { label: "6 months", days: 180 },
  "1y": { label: "1 year", days: 365 },
};
const PLACES: Record<string, string> = { bay: "Bay Area", ca: "California", all: "Anywhere" };
const str = (v: string | string[] | undefined) => (typeof v === "string" ? v : "");
const MAX_ROWS = 2000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY).toISOString().slice(0, 10);

export default async function LayoffsPage({ searchParams }: PageProps<"/layoffs">) {
  const { supabase, workspace } = await requirePageContext();
  const sp = await searchParams;
  const range = RANGES[str(sp.range)] ? str(sp.range) : "90d";
  const place = PLACES[str(sp.where)] ? str(sp.where) : "bay";
  const since = daysAgo(RANGES[range].days);

  let q = supabase
    .from("layoff_events")
    .select("id, source, company, company_key, matched_company_id, announced_on, effective_on, employees, percent, kind, county, address, industry, bay_area, source_url, about")
    .eq("tech", true)
    .gte("announced_on", since)
    .order("announced_on", { ascending: false })
    .limit(MAX_ROWS);
  if (place === "bay") q = q.eq("bay_area", true);
  if (place === "ca") q = q.or("source.eq.ca_warn,bay_area.eq.true");
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  const groups = groupLayoffs((data ?? []) as LayoffRow[]);

  // How many people the team knows at each company (matched network people).
  const ids = [...new Set(groups.flatMap((g) => g.matchedCompanyIds))];
  const known = new Map<string, number>();
  for (let i = 0; i < ids.length; i += 200) {
    const { data: people } = await supabase.from("network_people").select("matched_company_id").eq("workspace_id", workspace.id).in("matched_company_id", ids.slice(i, i + 200)).limit(20_000);
    for (const r of (people ?? []) as { matched_company_id: string }[]) known.set(r.matched_company_id, (known.get(r.matched_company_id) ?? 0) + 1);
  }
  const knownAt = (g: (typeof groups)[number]) => g.matchedCompanyIds.reduce((n, id) => n + (known.get(id) ?? 0), 0);
  const totalKnown = groups.reduce((n, g) => n + knownAt(g), 0);
  const link = (patch: Record<string, string>) => `/layoffs?${new URLSearchParams({ range, where: place, ...patch }).toString()}`;
  const networkDays = range === "30d" ? "30d" : range === "90d" ? "90d" : "180d";

  return (
    <PageBody>
      <PageHeader
        title="Layoffs"
        description={`Tech layoffs from California WARN notices and Layoffs.fyi, updated daily. ${groups.length} ${groups.length === 1 ? "company" : "companies"} in the last ${RANGES[range].label}${place === "all" ? "" : ` in ${PLACES[place] === "California" ? "California" : "the Bay Area"}`}.`}
        actions={
          place === "bay" && totalKnown > 0 ? (
            <Link href={`/network?layoffs=${networkDays}`} className="text-sm font-medium underline-offset-4 hover:underline">
              See the {totalKnown.toLocaleString()} people your team knows there
            </Link>
          ) : null
        }
      />
      <div className="mb-4 flex flex-wrap items-center gap-2 text-sm">
        {Object.entries(RANGES).map(([k, v]) => (
          <Pill key={k} href={link({ range: k })} active={k === range}>{v.label}</Pill>
        ))}
        <span className="mx-1 h-4 w-px bg-border" />
        {Object.entries(PLACES).map(([k, v]) => (
          <Pill key={k} href={link({ where: k })} active={k === place}>{v}</Pill>
        ))}
      </div>
      {groups.length === 0 ? (
        <EmptyState icon={TrendingDown} title="No layoffs found" description="Nothing matches these filters yet. New WARN notices and layoffs come in every day." />
      ) : (
        <div className="rounded-xl border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Company</TableHead>
                <TableHead>Announced</TableHead>
                <TableHead className="text-right">People</TableHead>
                <TableHead>Effective</TableHead>
                <TableHead>Where</TableHead>
                <TableHead>Source</TableHead>
                <TableHead className="text-right">Your network</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {groups.map((g) => {
                const n = knownAt(g);
                return (
                  <TableRow key={g.key}>
                    <TableCell className="max-w-72">
                      <div className="font-medium">{g.company}</div>
                      <div className="truncate text-xs text-muted-foreground" title={g.about ?? g.industry ?? ""}>{g.industry ?? g.about ?? ""}</div>
                    </TableCell>
                    <TableCell className="whitespace-nowrap">{g.latest}{g.notices > 1 && <span className="text-xs text-muted-foreground"> · {g.notices} notices</span>}</TableCell>
                    <TableCell className="text-right whitespace-nowrap">
                      {g.employees ? g.employees.toLocaleString() : "?"}
                      {g.percent ? <span className="text-xs text-muted-foreground"> · {Math.round(g.percent * 100)}%</span> : null}
                    </TableCell>
                    <TableCell className="whitespace-nowrap">{g.effective ?? "?"}</TableCell>
                    <TableCell className="max-w-56 truncate" title={g.places.join(", ")}>{g.places.join(", ") || (g.bayArea ? "Bay Area HQ" : "?")}</TableCell>
                    <TableCell>
                      <div className="flex flex-wrap gap-1">
                        {g.sources.map((s) =>
                          s.url ? (
                            <Badge key={s.source} variant="outline" asChild><a href={s.url} target="_blank" rel="noreferrer">{LAYOFF_SOURCE_LABEL[s.source]}</a></Badge>
                          ) : (
                            <Badge key={s.source} variant="outline">{LAYOFF_SOURCE_LABEL[s.source]}</Badge>
                          ),
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="text-right whitespace-nowrap">
                      {n > 0 ? (
                        <Link href={`/network?company=${encodeURIComponent(g.company)}`} className="font-medium underline-offset-4 hover:underline">{n.toLocaleString()} people</Link>
                      ) : g.matchedCompanyIds.length ? (
                        <span className="text-muted-foreground">None yet</span>
                      ) : (
                        <Link href={`/network?company=${encodeURIComponent(g.company)}`} className="text-muted-foreground underline-offset-4 hover:underline">Search</Link>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
      <p className="mt-3 text-xs text-muted-foreground">
        A layoff says the company cut jobs, not who was affected. WARN notices cover sites with 75+ employees and usually come about 60 days before the effective date; Layoffs.fyi adds smaller startups from news reports.
      </p>
    </PageBody>
  );
}

function Pill({ href, active, children }: { href: string; active: boolean; children: React.ReactNode }) {
  return (
    <Link href={href} className={cn("rounded-full border px-3 py-1", active ? "border-primary bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted")}>
      {children}
    </Link>
  );
}
