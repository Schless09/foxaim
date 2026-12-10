"use client";
/**
 * RecruiterBrain in the Unibox: its decision on a reply (timeline line) and the
 * conversation's planned future action (contact panel), which a person can
 * move to another date or clear. See notes/recruiter-brain.md.
 */
import { useCallback, useEffect, useMemo, useState, useTransition } from "react";
import { format } from "date-fns";
import { Brain, CalendarClock, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { createClient } from "@/lib/supabase/client";
import { REPLY_PLAY_LABEL, REPLY_PLAYS, type ReplyPlay } from "@/lib/campaigns/recruiter-brain-plays";
import { setReplyFollowUp } from "./actions";

const label = (p: unknown) => ((REPLY_PLAYS as readonly string[]).includes(String(p)) ? REPLY_PLAY_LABEL[p as ReplyPlay] : null);
const day = (iso: string) => format(new Date(iso), "MMM d, yyyy");

/** RecruiterBrain's two decisions, right under the reply they answer. */
export function BrainEvent({ detail }: { detail: Record<string, unknown> }) {
  const now = label(detail.play);
  if (!now) return null;
  const next = label(detail.next_play);
  const nextAt = typeof detail.next_at === "string" ? detail.next_at : null;
  const lead = detail.trigger === "follow_up" ? "Planned follow-up came due." : null;
  return (
    <div className="mx-auto my-2 flex max-w-md items-start gap-2 px-2 text-xs text-muted-foreground">
      <Brain className="mt-0.5 size-3.5 shrink-0 text-brand" />
      <p>
        <span className="font-medium text-foreground">RecruiterBrain</span>
        {lead ? <span className="ml-1.5">{lead}</span> : null}
        <span className="ml-1.5">Now: {detail.play === "none" ? "no reply" : now.toLowerCase()}</span>
        {next && nextAt ? <span> · Then: {next.toLowerCase()} on {day(nextAt)}</span> : <span> · Nothing planned after</span>}
        {detail.forced ? <span> · chosen by a person</span> : null}
        {typeof detail.reason === "string" && <span className="block">{detail.reason}</span>}
      </p>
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
