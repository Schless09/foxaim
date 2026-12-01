"use client";
import { useMemo, useRef, useState } from "react";
import { AlertTriangle, Braces, RefreshCw, Shuffle } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { countVariations, sampleVariations, seededRandom, validateSpintax } from "@/lib/spintax";
import { STANDARD_VARIABLES, SAMPLE_PROSPECT, extractVariables, renderMessage, type ProspectVariables } from "@/lib/personalization";

const SPIN_SNIPPET = "{SPIN}Hi|Hey|Hello{ENDSPIN}";

/** Message editor with Aimfox-style spintax helpers, validation and live preview. */
export function SpintaxEditor({
  value,
  onChange,
  customFields = [],
  maxLength,
  placeholder,
  rows = 6,
  sample = SAMPLE_PROSPECT,
  id,
}: {
  value: string;
  onChange: (v: string) => void;
  customFields?: string[];
  maxLength?: number;
  placeholder?: string;
  rows?: number;
  sample?: ProspectVariables;
  id?: string;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [seed, setSeed] = useState(1);
  const [showVariations, setShowVariations] = useState(false);
  const validation = useMemo(() => validateSpintax(value), [value]);
  const variations = useMemo(() => countVariations(value), [value]);
  const sampleWithCustom = useMemo<ProspectVariables>(
    () => ({ ...sample, custom: { ...Object.fromEntries(customFields.map((f) => [f, `[${f}]`])), ...sample.custom } }),
    [sample, customFields],
  );
  const preview = useMemo(() => renderMessage(value, sampleWithCustom, { random: seededRandom(seed), policy: "fallback", fallbacks: {} }), [value, sampleWithCustom, seed]);
  const unknownVars = extractVariables(value).filter((v) => !(STANDARD_VARIABLES as readonly string[]).includes(v) && !customFields.includes(v));

  const insert = (text: string) => {
    const el = ref.current;
    const start = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? value.length;
    const selected = value.slice(start, end);
    const snippet = text === SPIN_SNIPPET && selected ? `{SPIN}${selected}|{ENDSPIN}` : text;
    onChange(value.slice(0, start) + snippet + value.slice(end));
    requestAnimationFrame(() => {
      el?.focus();
      const pos = start + snippet.length;
      el?.setSelectionRange(pos, pos);
    });
  };

  const previewText = preview.ok ? preview.text : null;
  const length = previewText?.length ?? 0;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1">
        <Button type="button" variant="outline" size="xs" onClick={() => insert(SPIN_SNIPPET)} title="Wrap selection in a SPIN block"><Shuffle /> Spin</Button>
        {[...STANDARD_VARIABLES, ...customFields].map((v) => (
          <Button key={v} type="button" variant="ghost" size="xs" className="font-mono text-[11px] text-muted-foreground" onClick={() => insert(`{{${v}}}`)}>
            <Braces className="size-3" />{v}
          </Button>
        ))}
      </div>
      <Textarea
        id={id}
        ref={ref}
        rows={rows}
        value={value}
        placeholder={placeholder ?? "{SPIN}Hi|Hey{ENDSPIN} {{first_name}}, …"}
        onChange={(e) => onChange(e.target.value)}
        className={cn("font-mono text-[13px] leading-relaxed", !validation.valid && "border-destructive")}
        aria-invalid={!validation.valid}
      />
      {validation.errors.map((e, i) => <p key={i} className="flex items-center gap-1.5 text-xs text-destructive"><AlertTriangle className="size-3" />{e.message}</p>)}
      {validation.warnings.map((e, i) => <p key={i} className="flex items-center gap-1.5 text-xs text-warning"><AlertTriangle className="size-3" />{e.message}</p>)}
      {unknownVars.length > 0 && (
        <p className="flex items-center gap-1.5 text-xs text-warning"><AlertTriangle className="size-3" />Unknown variable{unknownVars.length > 1 ? "s" : ""}: {unknownVars.join(", ")}. Prospects without these fields are skipped unless a fallback is set.</p>
      )}

      {value.trim() && validation.valid && (
        <div className="rounded-lg border bg-muted/30">
          <div className="flex items-center justify-between border-b px-3 py-1.5">
            <span className="text-xs font-medium text-muted-foreground">Preview · {variations.toLocaleString()} variation{variations === 1 ? "" : "s"}</span>
            <div className="flex items-center gap-1">
              {maxLength && <span className={cn("mr-2 text-xs tabular-nums", length > maxLength ? "text-destructive" : "text-muted-foreground")}>{length}/{maxLength}</span>}
              <Button type="button" variant="ghost" size="xs" onClick={() => setShowVariations((s) => !s)}>{showVariations ? "Single" : "All variations"}</Button>
              <Button type="button" variant="ghost" size="icon-xs" onClick={() => setSeed((s) => s + 1)} aria-label="Regenerate preview"><RefreshCw /></Button>
            </div>
          </div>
          {showVariations ? (
            <ol className="max-h-64 divide-y overflow-y-auto">
              {sampleVariations(value, 10, seed).map((t, i) => {
                const r = renderMessage(t, sampleWithCustom, { policy: "fallback" });
                return <li key={i} className="px-3 py-2 text-sm whitespace-pre-wrap">{r.ok ? r.text : t}</li>;
              })}
            </ol>
          ) : (
            <p className="px-3 py-2.5 text-sm whitespace-pre-wrap">{previewText ?? <span className="text-muted-foreground">Preview unavailable</span>}</p>
          )}
          <p className="border-t px-3 py-1.5 text-[11px] text-muted-foreground">Sample prospect: {sample.first_name} {sample.last_name}, {sample.job_title} at {sample.company}</p>
        </div>
      )}
    </div>
  );
}
