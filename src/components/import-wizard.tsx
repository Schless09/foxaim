"use client";
import { useMemo, useRef, useState } from "react";
import { CheckCircle2, FileUp, Loader2, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Field } from "@/components/forms";
import { buildImportPlan, parseCsv, suggestMapping, STANDARD_FIELDS, type ColumnMapping, type ParsedCsv } from "@/lib/prospects/csv-import";
import { normalizeVariableKey } from "@/lib/personalization";
import { importProspectsBatch } from "@/app/(app)/prospects/actions";

const FIELD_LABEL: Record<string, string> = { first_name: "First name", last_name: "Last name", linkedin_url: "LinkedIn URL", company: "Company", job_title: "Job title", email: "Email" };
const BATCH = 500;

type Summary = { created: number; existing: number; addedToCampaign: number; alreadyInCampaign: number; skippedReplied: number; firstDegree: number; recentlyContacted: number; duplicatesInFile: number; errors: { row: number; error: string }[] };

export function ImportWizard({ campaignId, onDone }: { campaignId?: string; onDone?: (s: Summary) => void }) {
  const [csv, setCsv] = useState<ParsedCsv | null>(null);
  const [fileName, setFileName] = useState("");
  const [mapping, setMapping] = useState<ColumnMapping>({});
  const [tag, setTag] = useState("");
  const [progress, setProgress] = useState<number | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const plan = useMemo(() => (csv ? buildImportPlan(csv.rows, mapping) : null), [csv, mapping]);

  const onFile = async (f: File | undefined) => {
    if (!f) return;
    if (f.size > 15 * 1024 * 1024) return setFatal("File is larger than 15 MB.");
    const parsed = parseCsv(await f.text());
    if (!parsed.headers.length) return setFatal("Couldn't find a header row in that file.");
    setFatal(null);
    setFileName(f.name);
    setCsv(parsed);
    setMapping(suggestMapping(parsed.headers));
    setSummary(null);
  };

  const run = async () => {
    if (!csv) return;
    const total: Summary = { created: 0, existing: 0, addedToCampaign: 0, alreadyInCampaign: 0, skippedReplied: 0, firstDegree: 0, recentlyContacted: 0, duplicatesInFile: plan?.duplicatesInFile.length ?? 0, errors: [] };
    setProgress(0);
    for (let i = 0; i < csv.rows.length; i += BATCH) {
      const r = await importProspectsBatch({ rows: csv.rows.slice(i, i + BATCH), mapping, rowOffset: i, campaignId, tagName: tag || undefined });
      if (!r.ok) {
        setFatal(r.error);
        setProgress(null);
        return;
      }
      total.created += r.data.created;
      total.existing += r.data.existing;
      total.addedToCampaign += r.data.addedToCampaign;
      total.alreadyInCampaign += r.data.alreadyInCampaign;
      total.skippedReplied += r.data.skippedReplied;
      total.firstDegree += r.data.firstDegree;
      total.recentlyContacted += r.data.recentlyContacted;
      total.errors.push(...r.data.errors);
      setProgress(Math.min(100, Math.round(((i + BATCH) / csv.rows.length) * 100)));
    }
    setProgress(null);
    setSummary(total);
    onDone?.(total);
  };

  if (summary) {
    return (
      <div className="space-y-4">
        <div className="flex items-center gap-3 rounded-lg border border-success/30 bg-success/5 p-4">
          <CheckCircle2 className="size-5 text-success" />
          <div className="text-sm">
            <p className="font-medium">Import complete</p>
            <p className="text-muted-foreground">
              {summary.created} new · {summary.existing} already in workspace
              {campaignId ? ` · ${summary.addedToCampaign} added to campaign · ${summary.alreadyInCampaign} already in campaign` : ""}
              {summary.duplicatesInFile ? ` · ${summary.duplicatesInFile} duplicates in file` : ""} · {summary.errors.length} errors
            </p>
          </div>
        </div>
        {campaignId && summary.skippedReplied > 0 && (
          <p className="rounded-lg border border-warning/30 bg-warning/5 p-3 text-sm">
            <span className="font-medium">{summary.skippedReplied === 1 ? "1 lead wasn't" : `${summary.skippedReplied} leads weren't`} added: they already replied to us.</span>{" "}
            <span className="text-muted-foreground">They answered an earlier FoxAim, Aimfox or email campaign, so they&apos;re a conversation, not a cold lead.</span>
          </p>
        )}
        {campaignId && summary.firstDegree > 0 && (
          <p className="rounded-lg border bg-muted/40 p-3 text-sm">
            <span className="font-medium">{summary.firstDegree === 1 ? "1 lead is" : `${summary.firstDegree} leads are`} already 1st connections of your team.</span>{" "}
            <span className="text-muted-foreground">Open the campaign to move them into a message campaign sent by the teammate who knows them.</span>
          </p>
        )}
        {campaignId && summary.recentlyContacted > 0 && (
          <p className="rounded-lg border border-warning/30 bg-warning/5 p-3 text-sm">
            <span className="font-medium">{summary.recentlyContacted === 1 ? "1 lead was" : `${summary.recentlyContacted} leads were`} contacted by one of your accounts recently.</span>{" "}
            <span className="text-muted-foreground">Each goes to the account that already contacted them if it sends for this campaign; otherwise they&apos;re skipped so nobody hears from two of your accounts.</span>
          </p>
        )}
        {summary.errors.length > 0 && <ErrorList errors={summary.errors} />}
        <Button variant="outline" onClick={() => { setCsv(null); setSummary(null); }}>Import another file</Button>
      </div>
    );
  }

  if (!csv) {
    return (
      <div className="space-y-3">
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => { e.preventDefault(); void onFile(e.dataTransfer.files[0]); }}
          className="flex w-full flex-col items-center justify-center gap-2 rounded-xl border border-dashed px-6 py-12 text-center transition-colors hover:bg-muted/40"
        >
          <FileUp className="size-6 text-muted-foreground" />
          <span className="text-sm font-medium">Drop a CSV file or click to browse</span>
          <span className="text-xs text-muted-foreground">Needs a LinkedIn profile URL column. Up to 10,000 rows.</span>
        </button>
        <input ref={inputRef} type="file" accept=".csv,text/csv" className="hidden" onChange={(e) => void onFile(e.target.files?.[0])} />
        {fatal && <p className="text-sm text-destructive">{fatal}</p>}
      </div>
    );
  }

  const preview = plan?.valid.slice(0, 5) ?? [];
  const customKeys = [...new Set(Object.values(mapping).filter((m) => m.startsWith("custom:")).map((m) => m.slice(7)))];

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between text-sm">
        <span><span className="font-medium">{fileName}</span> · {csv.rows.length.toLocaleString()} rows</span>
        <Button variant="ghost" size="sm" onClick={() => setCsv(null)}>Change file</Button>
      </div>

      <div className="space-y-2">
        <h3 className="text-sm font-medium">Map columns</h3>
        <div className="divide-y rounded-lg border">
          {csv.headers.map((h) => (
            <div key={h} className="grid grid-cols-[1fr_auto_1fr] items-center gap-3 px-3 py-2">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">{h}</p>
                <p className="truncate text-xs text-muted-foreground">{csv.rows[0]?.[h] || "—"}</p>
              </div>
              <span className="text-muted-foreground">→</span>
              <Select value={mapping[h]} onValueChange={(val) => setMapping({ ...mapping, [h]: val as ColumnMapping[string] })}>
                <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {STANDARD_FIELDS.map((f) => <SelectItem key={f} value={f}>{FIELD_LABEL[f]}</SelectItem>)}
                  <SelectItem value={`custom:${normalizeVariableKey(h) || "field"}`}>Custom field: {`{{${normalizeVariableKey(h) || "field"}}}`}</SelectItem>
                  <SelectItem value="ignore">Don&apos;t import</SelectItem>
                </SelectContent>
              </Select>
            </div>
          ))}
        </div>
        {customKeys.length > 0 && <p className="text-xs text-muted-foreground">Custom fields become variables: {customKeys.map((k) => `{{${k}}}`).join(", ")}</p>}
      </div>

      {plan && (
        <div className="grid gap-3 sm:grid-cols-3">
          <Stat label="Ready to import" value={plan.valid.length} tone="ok" />
          <Stat label="Duplicates in file" value={plan.duplicatesInFile.length} tone={plan.duplicatesInFile.length ? "warn" : undefined} />
          <Stat label="Invalid rows" value={plan.errors.length} tone={plan.errors.length ? "error" : undefined} />
        </div>
      )}
      {plan && plan.errors.length > 0 && <ErrorList errors={plan.errors} />}

      {preview.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-sm font-medium">Preview</h3>
          <div className="overflow-x-auto rounded-lg border">
            <Table>
              <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>Company</TableHead><TableHead>Title</TableHead><TableHead>Profile</TableHead></TableRow></TableHeader>
              <TableBody>
                {preview.map((p) => (
                  <TableRow key={p.linkedin_url_normalized}>
                    <TableCell>{[p.first_name, p.last_name].filter(Boolean).join(" ") || "—"}</TableCell>
                    <TableCell>{p.company ?? "—"}</TableCell>
                    <TableCell>{p.job_title ?? "—"}</TableCell>
                    <TableCell className="max-w-48 truncate font-mono text-xs">{p.public_identifier}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      )}

      <Field label="Tag imported prospects (optional)" className="max-w-xs"><Input value={tag} onChange={(e) => setTag(e.target.value)} placeholder="e.g. webinar-dec" /></Field>
      {fatal && <p className="text-sm text-destructive">{fatal}</p>}
      {progress !== null && <Progress value={progress} />}
      <Button onClick={run} disabled={!plan?.valid.length || progress !== null}>
        {progress !== null ? <><Loader2 className="animate-spin" /> Importing…</> : `Import ${plan?.valid.length ?? 0} prospects`}
      </Button>
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: "ok" | "warn" | "error" }) {
  return (
    <div className="rounded-lg border p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className={cn("text-xl font-semibold tabular-nums", tone === "ok" && "text-success", tone === "warn" && "text-warning", tone === "error" && "text-destructive")}>{value.toLocaleString()}</p>
    </div>
  );
}

function ErrorList({ errors }: { errors: { row: number; error: string }[] }) {
  return (
    <details className="rounded-lg border border-destructive/20 bg-destructive/5 text-sm">
      <summary className="flex cursor-pointer items-center gap-2 px-3 py-2 font-medium text-destructive"><TriangleAlert className="size-4" /> {errors.length} row{errors.length === 1 ? "" : "s"} skipped</summary>
      <ul className="max-h-48 space-y-0.5 overflow-y-auto px-3 pb-3 text-xs">
        {errors.slice(0, 200).map((e, i) => <li key={i}><span className="font-mono text-muted-foreground">Row {e.row}:</span> {e.error}</li>)}
      </ul>
    </details>
  );
}
