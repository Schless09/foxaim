"use client";
/**
 * RecruiterBrain in the Unibox: its decision on a reply (timeline line) and the
 * conversation's planned future action (contact panel), which a person can
 * move to another date or clear, and what it remembers about the person
 * (relationship memory). See notes/recruiter-brain.md.
 */
import { useCallback, useEffect, useMemo, useState, useTransition } from "react";
import { format } from "date-fns";
import { Brain, CalendarClock, Plus, Quote, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { createClient } from "@/lib/supabase/client";
import { REPLY_PLAY_LABEL, REPLY_PLAYS, type ReplyPlay } from "@/lib/campaigns/recruiter-brain-plays";
import { assessmentFromRow } from "@/lib/campaigns/recruiter-brain-assessment";
import { AssessmentLine } from "@/components/drafts/assessment";
import { FACT_KIND_LABEL, FACT_KINDS, type FactKind } from "@/lib/people/fact-kinds";
import { addMemoryFact, forgetMemoryFact, listMemory, setReplyFollowUp } from "./actions";

const label = (p: unknown) => ((REPLY_PLAYS as readonly string[]).includes(String(p)) ? REPLY_PLAY_LABEL[p as ReplyPlay] : null);
const day = (iso: string) => format(new Date(iso), "MMM d, yyyy");
const WOKEN: Record<string, string> = { job_change: "they changed jobs", work_anniversary: "work anniversary coming up", company_news: "news at their company", they_wrote: "they wrote to the team", matching_role: "a new role may fit them", layoff: "layoffs at their company" };

/** RecruiterBrain's two decisions, right under the reply they answer. */
export function BrainEvent({ detail }: { detail: Record<string, unknown> }) {
  const now = label(detail.play);
  if (!now) return null;
  const next = label(detail.next_play);
  const nextAt = typeof detail.next_at === "string" ? detail.next_at : null;
  const sent = typeof detail.sent_count === "number" ? detail.sent_count : null;
  const lead =
    detail.trigger === "follow_up" ? (typeof detail.woken_by === "string" && WOKEN[detail.woken_by] ? `Follow-up brought forward: ${WOKEN[detail.woken_by]}.` : "Planned follow-up came due.")
    : detail.trigger === "quiet" ? `Connected but quiet${sent ? ` after ${sent} message${sent === 1 ? "" : "s"}` : ""}.`
    : null;
  return (
    <div className="mx-auto my-2 flex max-w-md items-start gap-2 px-2 text-xs text-muted-foreground">
      <Brain className="mt-0.5 size-3.5 shrink-0 text-brand" />
      <div>
        <span className="font-medium text-foreground">RecruiterBrain</span>
        {lead ? <span className="ml-1.5">{lead}</span> : null}
        <span className="ml-1.5">Now: {detail.play === "none" ? "no reply" : now.toLowerCase()}</span>
        {next && nextAt ? <span> · Then: {next.toLowerCase()} on {day(nextAt)}</span> : <span> · Nothing planned after</span>}
        {detail.forced ? <span> · chosen by a person</span> : null}
        {typeof detail.reason === "string" && <span className="block">{detail.reason}</span>}
        <AssessmentLine assessment={assessmentFromRow(detail.assessment)} />
      </div>
    </div>
  );
}

type Plan = { id: string; next_play: ReplyPlay; next_at: string; next_reason: string | null };

/** The conversation's scheduled future action, if any. */
export function NextActionSection({ conversationId, canEdit, refreshKey }: { conversationId: string; canEdit: boolean; refreshKey?: unknown }) {
  const supabase = useMemo(() => createClient(), []);
  const [plan, setPlan] = useState<Plan | null | undefined>(undefined);
  const [editing, setEditing] = useState(false);
  const [on, setOn] = useState("");
  const [minDate, setMinDate] = useState("");
  const [pending, start] = useTransition();

  const load = useCallback(async () => {
    const { data } = await supabase.from("reply_plans").select("id, next_play, next_at, next_reason").eq("conversation_id", conversationId).eq("status", "scheduled").order("created_at", { ascending: false }).limit(1);
    setPlan((data?.[0] as Plan | undefined) ?? null);
  }, [supabase, conversationId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load, refreshKey]);

  if (!plan) return null;
  const save = (value: string | null) =>
    start(async () => {
      const r = await setReplyFollowUp({ conversationId, on: value });
      if (!r.ok) return void toast.error(r.error);
      toast.success(value ? `RecruiterBrain will follow up on ${day(`${value}T15:00:00Z`)}` : "Follow-up cleared");
      setEditing(false);
      void load();
    });

  return (
    <div className="space-y-2 border-b px-5 py-4">
      <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground"><Brain className="size-3.5 text-brand" /> RecruiterBrain · next action</p>
      <p className="flex items-center gap-1.5 text-sm"><CalendarClock className="size-3.5 text-muted-foreground" />{REPLY_PLAY_LABEL[plan.next_play]} on {day(plan.next_at)}</p>
      {plan.next_reason && <p className="text-xs text-muted-foreground">{plan.next_reason}</p>}
      <p className="text-[11px] text-muted-foreground">On that date RecruiterBrain looks again and drafts the follow-up for you to review. A reply from them before then replaces this plan.</p>
      {canEdit && (editing ? (
        <form className="flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (on) save(on); }}>
          <Input type="date" value={on} min={minDate} onChange={(e) => setOn(e.target.value)} className="h-7 text-xs" aria-label="Follow-up date" />
          <Button size="xs" disabled={!on || pending}>Save</Button>
          <Button type="button" size="xs" variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>
        </form>
      ) : (
        <div className="flex gap-2">
          <Button size="xs" variant="outline" disabled={pending} onClick={() => { setOn(plan.next_at.slice(0, 10)); setMinDate(format(new Date(Date.now() + 86400_000), "yyyy-MM-dd")); setEditing(true); }}>Change date</Button>
          <Button size="xs" variant="ghost" disabled={pending} onClick={() => save(null)}><X /> Clear</Button>
        </div>
      ))}
    </div>
  );
}

type Fact = { id: string; kind: FactKind; statement: string; certainty: "confirmed" | "inferred"; source: "reply" | "person"; quote: string | null; observed_at: string; expires_at: string | null };

/**
 * Relationship memory: what RecruiterBrain remembers about this person, learned
 * from their replies or written down by a teammate. Only facts learned in this
 * workspace are listed; RecruiterBrain also uses those from other workspaces.
 */
export function MemorySection({ conversationId, canEdit, refreshKey }: { conversationId: string; canEdit: boolean; refreshKey?: unknown }) {
  const [facts, setFacts] = useState<Fact[] | null>(null);
  const [elsewhere, setElsewhere] = useState(0);
  const [adding, setAdding] = useState(false);
  const [kind, setKind] = useState<FactKind>("job_search");
  const [statement, setStatement] = useState("");
  const [pending, start] = useTransition();

  const load = useCallback(async () => {
    const r = await listMemory({ conversationId });
    if (!r.ok) return;
    setFacts(r.data.facts as Fact[]);
    setElsewhere(r.data.elsewhere);
  }, [conversationId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load, refreshKey]);

  if (facts === null) return null;
  const add = () =>
    start(async () => {
      const r = await addMemoryFact({ conversationId, kind, statement, expiresOn: null });
      if (!r.ok) return void toast.error(r.error);
      toast.success("RecruiterBrain will remember that");
      setStatement("");
      setAdding(false);
      void load();
    });
  const forget = (factId: string) =>
    start(async () => {
      const r = await forgetMemoryFact({ conversationId, factId });
      if (!r.ok) return void toast.error(r.error);
      void load();
    });

  return (
    <div className="space-y-2 border-b px-5 py-4">
      <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground"><Brain className="size-3.5 text-brand" /> RecruiterBrain · what we know</p>
      {facts.length === 0 && <p className="text-xs text-muted-foreground">Nothing yet. RecruiterBrain learns from their replies, and you can add what you learn elsewhere.</p>}
      <ul className="space-y-2">
        {facts.map((f) => (
          <li key={f.id} className="group text-sm">
            <div className="flex items-start gap-1.5">
              <span className="flex-1">{f.statement}</span>
              {canEdit && (
                <button type="button" className="text-muted-foreground opacity-0 transition group-hover:opacity-100 hover:text-foreground" disabled={pending} onClick={() => forget(f.id)} aria-label="Forget this">
                  <X className="size-3.5" />
                </button>
              )}
            </div>
            {f.quote && <p className="mt-0.5 flex gap-1 text-xs italic text-muted-foreground"><Quote className="mt-0.5 size-3 shrink-0" />{f.quote}</p>}
            <p className="text-[11px] text-muted-foreground">
              {FACT_KIND_LABEL[f.kind]} · {f.source === "person" ? "added by the team" : f.certainty === "confirmed" ? "they said" : "inferred"} · {day(f.observed_at)}
              {f.expires_at ? ` · trusted until ${day(f.expires_at)}` : ""}
            </p>
          </li>
        ))}
      </ul>
      {elsewhere > 0 && <p className="text-[11px] text-muted-foreground">RecruiterBrain also knows {elsewhere} {elsewhere === 1 ? "thing" : "things"} from other workspaces. It uses them to decide, and never mentions them.</p>}
      {canEdit && (adding ? (
        <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); if (statement.trim()) add(); }}>
          <select value={kind} onChange={(e) => setKind(e.target.value as FactKind)} className="h-7 w-full rounded-md border bg-background px-2 text-xs" aria-label="Kind">
            {FACT_KINDS.map((k) => <option key={k} value={k}>{FACT_KIND_LABEL[k]}</option>)}
          </select>
          <Input value={statement} onChange={(e) => setStatement(e.target.value)} maxLength={300} placeholder="e.g. Open to a move after their March vesting cliff" className="h-7 text-xs" aria-label="What you learned" />
          <div className="flex gap-2">
            <Button size="xs" disabled={!statement.trim() || pending}>Remember</Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => setAdding(false)}>Cancel</Button>
          </div>
        </form>
      ) : (
        <Button size="xs" variant="outline" disabled={pending} onClick={() => setAdding(true)}><Plus /> Add what you learned</Button>
      ))}
    </div>
  );
}
