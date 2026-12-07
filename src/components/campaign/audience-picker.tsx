"use client";
import { Briefcase, UserSearch } from "lucide-react";
import { cn } from "@/lib/utils";
import { AUDIENCE_HINT, AUDIENCE_LABEL, CAMPAIGN_AUDIENCES, type CampaignAudience } from "@/lib/campaigns/audience";

const ICON = { recruiting: UserSearch, business_development: Briefcase } as const;

export function AudiencePicker({ value, onChange, disabled }: { value: CampaignAudience | null; onChange: (v: CampaignAudience) => void; disabled?: boolean }) {
  return (
    <div role="radiogroup" aria-label="Audience" className="grid gap-2 sm:grid-cols-2">
      {CAMPAIGN_AUDIENCES.map((a) => {
        const Icon = ICON[a];
        const on = value === a;
        return (
          <button
            key={a}
            type="button"
            role="radio"
            aria-checked={on}
            disabled={disabled}
            onClick={() => onChange(a)}
            className={cn(
              "flex items-start gap-3 rounded-xl border p-3 text-left transition-colors hover:bg-muted/40 disabled:opacity-60",
              on && "border-brand bg-brand/5 ring-1 ring-brand",
            )}
          >
            <Icon className={cn("mt-0.5 size-4 shrink-0", on ? "text-brand" : "text-muted-foreground")} />
            <span>
              <span className="block text-sm font-medium">{AUDIENCE_LABEL[a]}</span>
              <span className="block text-xs text-muted-foreground">{AUDIENCE_HINT[a]}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
