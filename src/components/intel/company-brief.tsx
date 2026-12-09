import { Building2, ExternalLink } from "lucide-react";
import { briefLine, recentNews, type CompanyBrief } from "@/lib/intel/company-brief";

/**
 * The company facts an AI decision was made with: funding, size and recent
 * news, with links. Dates are relative to when the brief was researched.
 */
export function CompanyBriefLine({ brief }: { brief: CompanyBrief }) {
  const asOf = new Date(brief.researchedAt);
  const line = briefLine(brief, asOf);
  const news = recentNews(brief, asOf).slice(0, 3);
  return (
    <div className="space-y-0.5 text-xs">
      <p className="flex items-start gap-1.5">
        <Building2 className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
        <span>
          <span className="font-medium">{brief.name}</span>
          {line ? <span className="text-muted-foreground"> · {line}</span> : null}
        </span>
      </p>
      {news.map((n, i) => (
        <p key={i} className="pl-5 text-muted-foreground">
          {n.date} · {n.kind}: {n.url ? (
            <a href={n.url} target="_blank" rel="noreferrer" className="underline-offset-2 hover:underline">{n.headline}<ExternalLink className="ml-0.5 inline size-3" /></a>
          ) : n.headline}
        </p>
      ))}
    </div>
  );
}
