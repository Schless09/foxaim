"use client";
/**
 * RecruiterBrain's assessment next to a decision: fit and timing (judged
 * separately), confidence, and any mismatch code found between them and the
 * play. Evidence, unknowns and risks open on click.
 */
import { AlertTriangle } from "lucide-react";
import { FIT_LABEL, TIMING_LABEL, type Assessment } from "@/lib/campaigns/recruiter-brain-assessment";

const FIT_TONE: Record<Assessment["fit"], string> = { strong: "text-emerald-700 dark:text-emerald-400", good: "text-emerald-700 dark:text-emerald-400", weak: "text-amber-700 dark:text-amber-400", poor: "text-red-700 dark:text-red-400", unknown: "text-muted-foreground" };
const TIMING_TONE: Record<Assessment["timing"], string> = { now: "text-emerald-700 dark:text-emerald-400", soon: "text-foreground", later: "text-amber-700 dark:text-amber-400", unknown: "text-muted-foreground" };

function List({ title, items }: { title: string; items: string[] }) {
  if (!items.length) return null;
  return (
    <div>
      <p className="font-medium text-foreground">{title}</p>
      <ul className="list-disc pl-4">{items.map((x, i) => <li key={i}>{x}</li>)}</ul>
    </div>
  );
}

export function AssessmentLine({ assessment: a }: { assessment: Assessment | null | undefined }) {
  if (!a) return null;
  return (
    <details className="group text-xs text-muted-foreground">
      <summary className="cursor-pointer list-none select-none [&::-webkit-details-marker]:hidden">
        <span className={FIT_TONE[a.fit]}>{FIT_LABEL[a.fit]}</span>
        {" · "}<span className={TIMING_TONE[a.timing]}>{TIMING_LABEL[a.timing]}</span>
        {" · "}{a.confidence} confidence
        <span className="ml-1 underline-offset-2 group-open:hidden hover:underline">Why?</span>
      </summary>
      <div className="mt-1.5 space-y-1.5 border-l pl-3">
        <List title="Fit" items={a.fitEvidence} />
        <List title="Timing" items={a.timingEvidence} />
        <List title="Unknown" items={a.unknowns} />
        <List title="Risks" items={a.risks} />
      </div>
      {a.warnings.length > 0 && (
        <p className="mt-1 flex items-start gap-1 text-amber-700 dark:text-amber-400"><AlertTriangle className="mt-0.5 size-3 shrink-0" />{a.warnings.join("; ")}</p>
      )}
    </details>
  );
}
