"use client";
import type { Assessment } from "@/lib/campaigns/recruiter-brain-assessment";
import { AssessmentLine } from "./assessment";
import { CompanyBriefLine } from "@/components/intel/company-brief";
import type { CompanyBrief } from "@/lib/intel/company-brief";
import { useState, useTransition } from "react";
import Link from "next/link";
import { formatDistanceToNowStrict } from "date-fns";
import { AlertTriangle, Check, Compass, ExternalLink, Loader2, RefreshCw, Sparkles, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { approveDraft, changeDraftPlay, discardDraft, regenerateDraft } from "@/app/(app)/drafts/actions";
import { PLAYS, PLAY_LABEL, type Play } from "@/lib/intel/insights";

export type DraftView = {
  id: string;
  source: "step" | "reply";
  channel: "linkedin" | "email";
  action: string;
  subject: string | null;
  body: string;
  ai_body: string;
  review_reason: string | null;
  model: string;
  created_at: string;
  error: string | null;
  prospectName: string;
  /** The lead's LinkedIn profile. */
  prospectUrl?: string | null;
  prospectLine?: string | null;
  campaign?: { id: string; name: string } | null;
  stepLabel?: string | null;
  conversationId?: string | null;
  /** The sending LinkedIn account (often a teammate's). */
  senderName?: string | null;
  /** Latest messages of the conversation, oldest first. */
  context?: { direction: "inbound" | "outbound"; body: string; sent_at: string }[];
  /** RecruiterBrain drafts (a "RecruiterBrain picks the play" step, or a reply): the play and why. */
  play?: Play | null;
  playReason?: string | null;
  /** Written on a hand-off step ("RecruiterBrain checks first"): the pitch play hands the lead off instead. */
  handoff?: boolean;
  /** The company brief the AI decided with. */
  company?: CompanyBrief | null;
  /** RecruiterBrain's fit and timing behind the play. */
  assessment?: Assessment | null;
};

const ACTION_LABEL: Record<string, string> = { message: "LinkedIn message", inmail: "InMail", email: "Email", manual_message: "LinkedIn reply" };

/** Review card for one AI draft: edit, approve, regenerate with guidance, or discard. */
export function DraftCard({ draft: d, compact = false, onDone }: { draft: DraftView; compact?: boolean; onDone?: () => void }) {
  const [subject, setSubject] = useState(d.subject ?? "");
  const [body, setBody] = useState(d.body);
  const [guidance, setGuidance] = useState("");
  const [showGuide, setShowGuide] = useState(false);
  const [pending, start] = useTransition();
  const [sending, setSending] = useState(false);
  const hasSubject = d.channel === "email" || d.action === "inmail";
  const edited = !sending && body !== d.body || (hasSubject && subject !== (d.subject ?? ""));

  const run = (fn: () => Promise<{ ok: boolean; error?: string }>, success: string) =>
    start(async () => {
      const r = await fn();
      if (!r.ok) return void toast.error(r.error ?? "Something went wrong");
      toast.success(success);
      onDone?.();
    });

  const send = () => {
    // A reply in a conversation leaves the composer at once; the Send button spins until it settles.
    const text = body;
    const clear = compact && d.source === "reply";
    setSending(true);
    if (clear) setBody("");
    run(async () => {
      const r = await approveDraft({ draftId: d.id, subject: hasSubject ? subject || null : null, body: text })
        .catch((e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : "Send failed" }));
      setSending(false);
      if (!r.ok) {
        if (clear) setBody(text);
        return r;
      }
      if (r.data.outcome === "simulated") toast.message("Simulated (test mode): not sent to LinkedIn");
      if (r.data.outcome === "unknown") toast.warning("Delivery couldn't be confirmed. We'll verify before any retry.");
      return r;
    }, d.source === "reply" ? "Sent" : "Approved: it goes out with the next sends, within the account's limits");
  };
  const changePlay = (play: Play) => start(async () => {
    const r = await changeDraftPlay({ draftId: d.id, play });
    if (!r.ok) return void toast.error(r.error ?? "Something went wrong");
    toast.success(r.data.message);
    onDone?.();
  });

  // In a conversation the draft is the composer: one slim line for the play (its reason and
  // fit and timing are already on the timeline), the review note on one line, then the text.
  if (compact) return (
    <div className="rounded-xl border border-brand/30 bg-background focus-within:ring-2 focus-within:ring-ring/30">
      <div className="flex items-center gap-2 px-3 pt-2 text-xs">
        <Sparkles className="size-3.5 shrink-0 text-brand" />
        <span className="font-medium">{d.play ? "RecruiterBrain draft" : "AI draft"}</span>
        {d.play && <PlaySelect draft={d} disabled={pending} onChange={changePlay} />}
        <span className="ml-auto truncate text-[11px] text-muted-foreground">{edited ? "Edited · " : ""}{d.model === "mock" ? "placeholder (dev mode)" : `written by ${d.model}`}</span>
      </div>
      {d.review_reason && <ReviewNote text={d.review_reason} />}
      {d.error && <p className="px-3 pt-1 text-xs text-destructive">{d.error}</p>}
      {hasSubject && <Input value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="Subject" maxLength={200} aria-label="Subject" className="mx-3 mt-2 w-[calc(100%-1.5rem)]" />}
      <Textarea
        value={body}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && body.trim() && !pending) { e.preventDefault(); send(); } }}
        disabled={sending}
        rows={3}
        aria-label="Message"
        className="max-h-40 resize-none border-0 shadow-none focus-visible:ring-0"
      />
      {showGuide && (
        <div className="flex gap-2 px-3 pb-2">
          <Input value={guidance} onChange={(e) => setGuidance(e.target.value)} placeholder="e.g. shorter, mention our free trial, more formal" maxLength={500} className="h-8" />
          <Button variant="outline" size="sm" disabled={pending} onClick={() => run(() => regenerateDraft({ draftId: d.id, guidance: guidance || null }), "New draft ready")}>
            {pending ? <Loader2 className="animate-spin" /> : <RefreshCw />} Rewrite
          </Button>
        </div>
      )}
      <div className="flex items-center gap-1.5 px-3 pb-2">
        <Button variant="ghost" size="sm" disabled={pending} onClick={() => setShowGuide((v) => !v)}><RefreshCw /> Rewrite…</Button>
        <Button variant="ghost" size="sm" className="hover:text-destructive" disabled={pending} onClick={() => run(() => discardDraft({ draftId: d.id }), "Discarded")}><Trash2 /> Discard</Button>
        <Button size="sm" className="ml-auto" disabled={pending || !body.trim()} onClick={send}>{sending ? <><Loader2 className="animate-spin" /> Sending…</> : <>{pending ? <Loader2 className="animate-spin" /> : <Check />} Send</>}</Button>
      </div>
    </div>
  );

  return (
    <div className={cn("rounded-xl border bg-card", !compact && "shadow-xs")}>
      <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2.5 text-sm">
        <Sparkles className="size-4 text-brand" />
        {!compact && d.prospectUrl ? (
          <a href={d.prospectUrl} target="_blank" rel="noopener noreferrer" className="font-medium underline-offset-2 hover:text-brand hover:underline">{d.prospectName}</a>
        ) : (
          <span className="font-medium">{compact ? (d.play ? "RecruiterBrain suggested reply" : "AI suggested reply") : d.prospectName}</span>
        )}
        {!compact && d.prospectLine && <span className="truncate text-xs text-muted-foreground">{d.prospectLine}</span>}
        <span className="ml-auto text-xs text-muted-foreground">
          {ACTION_LABEL[d.action] ?? d.action}
          {d.campaign && !compact ? <> · <Link href={`/campaigns/${d.campaign.id}`} className="underline-offset-2 hover:underline">{d.campaign.name}</Link></> : null}
          {d.stepLabel ? ` · ${d.stepLabel}` : ""} · {formatDistanceToNowStrict(new Date(d.created_at), { addSuffix: true })}
        </span>
      </div>
      <div className="space-y-3 p-4">
        {!compact && <Context draft={d} />}
        {d.play && <PlayBar draft={d} disabled={pending} onChange={changePlay} />}
        {d.company?.name && <CompanyBriefLine brief={d.company} />}
        {d.review_reason && (
          <p className="flex gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs"><AlertTriangle className="mt-0.5 size-3.5 shrink-0" />{d.review_reason}</p>
        )}
        {d.error && <p className="text-xs text-destructive">{d.error}</p>}
        {hasSubject && <Input value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="Subject" maxLength={200} aria-label="Subject" />}
        {!compact && <p className="-mb-1.5 text-[11px] font-medium text-muted-foreground">{d.source === "reply" ? "Suggested reply" : "Drafted message"}{d.senderName ? <> from <span className="text-brand">{d.senderName}</span></> : ""}</p>}
        <Textarea value={body} onChange={(e) => setBody(e.target.value)} rows={compact ? 4 : 6} aria-label="Message" />
        {showGuide && (
          <div className="flex gap-2">
            <Input value={guidance} onChange={(e) => setGuidance(e.target.value)} placeholder="e.g. shorter, mention our free trial, more formal" maxLength={500} />
            <Button variant="outline" size="sm" disabled={pending} onClick={() => run(() => regenerateDraft({ draftId: d.id, guidance: guidance || null }), "New draft ready")}>
              {pending ? <Loader2 className="animate-spin" /> : <RefreshCw />} Rewrite
            </Button>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" disabled={pending || !body.trim()} onClick={send}>
            {pending ? <Loader2 className="animate-spin" /> : <Check />} {d.source === "reply" ? "Send" : "Approve"}
          </Button>
          <Button variant="outline" size="sm" disabled={pending} onClick={() => setShowGuide((v) => !v)}><RefreshCw /> Rewrite…</Button>
          <Button variant="ghost" size="sm" className="hover:text-destructive" disabled={pending} onClick={() => run(() => discardDraft({ draftId: d.id }), d.source === "step" ? "Discarded: this step is skipped for them" : "Discarded")}>
            <Trash2 /> Discard
          </Button>
          <span className="ml-auto text-[11px] text-muted-foreground">{edited ? "Edited · " : ""}{d.model === "mock" ? "placeholder (dev mode)" : `written by ${d.model}`}</span>
        </div>
      </div>
    </div>
  );
}

const playOptions = (d: DraftView) => PLAYS.filter((p) => p !== "suppress" && (d.source !== "reply" || (p !== "wait" && p !== "skip")));
const playOptionLabel = (d: DraftView, p: Play) => (p === d.play ? PLAY_LABEL[p] : p === "wait" ? "Wait (send nothing now)" : p === "skip" ? "Skip this lead" : p === "pitch" && d.handoff ? "Hand off instead (for the pitch)" : `Rewrite as: ${PLAY_LABEL[p]}`);

/** The play as a small picker; its reason shows on hover. */
function PlaySelect({ draft: d, disabled, onChange }: { draft: DraftView; disabled: boolean; onChange: (p: Play) => void }) {
  return (
    <Select value={d.play!} disabled={disabled} onValueChange={(v) => v !== d.play && onChange(v as Play)}>
      <SelectTrigger size="sm" className="h-6 w-auto gap-1 px-2 text-xs" aria-label="Change the play" title={d.playReason ?? undefined}><SelectValue /></SelectTrigger>
      <SelectContent>
        {playOptions(d).map((p) => <SelectItem key={p} value={p}>{playOptionLabel(d, p)}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}

/** Why a person should look before sending: one line, the rest on click. */
function ReviewNote({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <button type="button" onClick={() => setOpen((v) => !v)} className="mx-3 mt-1.5 flex w-[calc(100%-1.5rem)] items-start gap-1.5 text-left text-xs text-amber-700 dark:text-amber-400" title={open ? undefined : text}>
      <AlertTriangle className="mt-0.5 size-3 shrink-0" />
      <span className={cn(!open && "line-clamp-1")}>{text}</span>
    </button>
  );
}

/** The play RecruiterBrain picked and why; picking another one rewrites the draft for it (or holds / skips the lead). */
function PlayBar({ draft: d, disabled, onChange }: { draft: DraftView; disabled: boolean; onChange: (p: Play) => void }) {
  return (
    <div className="flex flex-wrap items-start gap-2 rounded-lg border border-brand/30 bg-brand/5 px-3 py-2 text-xs">
      <Compass className="mt-0.5 size-3.5 shrink-0 text-brand" />
      <div className="min-w-0 flex-1">
        <span className="font-medium">RecruiterBrain play: {PLAY_LABEL[d.play!]}</span>
        {d.playReason ? <span className="text-muted-foreground"> · {d.playReason}</span> : null}
        <AssessmentLine assessment={d.assessment} />
      </div>
      <Select value={d.play!} disabled={disabled} onValueChange={(v) => v !== d.play && onChange(v as Play)}>
        <SelectTrigger size="sm" className="h-7 w-44" aria-label="Change the play"><SelectValue /></SelectTrigger>
        <SelectContent>
          {playOptions(d).map((p) => <SelectItem key={p} value={p}>{playOptionLabel(d, p)}</SelectItem>)}
        </SelectContent>
      </Select>
    </div>
  );
}

/** The conversation so far, so the reviewer can judge the draft in context. */
function Context({ draft: d }: { draft: DraftView }) {
  const msgs = d.context ?? [];
  const [all, setAll] = useState(false);
  const shown = all ? msgs : msgs.slice(-4);
  const first = d.prospectName.split(" ")[0];
  return (
    <div className="rounded-lg border bg-muted/30">
      <div className="flex items-center gap-2 border-b px-3 py-1.5 text-[11px] text-muted-foreground">
        <span>Conversation{d.senderName ? <> with <span className="font-medium text-brand">{d.senderName}</span></> : null}</span>
        {msgs.length > shown.length && (
          <button className="text-brand hover:underline" onClick={() => setAll(true)}>Show {msgs.length - shown.length} earlier</button>
        )}
        {d.conversationId && (
          <Link href={`/unibox?c=${d.conversationId}`} className="ml-auto inline-flex items-center gap-1 text-brand hover:underline">Open in Unibox <ExternalLink className="size-3" /></Link>
        )}
      </div>
      {shown.length === 0 ? (
        <p className="px-3 py-2.5 text-xs text-muted-foreground">No messages yet: this would be the first message to {first}.</p>
      ) : (
        <div className="max-h-80 space-y-1.5 overflow-y-auto px-3 py-2.5">
          {shown.map((m, i) => (
            <div key={i} className={cn("flex flex-col", m.direction === "outbound" ? "items-end" : "items-start")}>
              <div className={cn("max-w-[85%] rounded-2xl px-3 py-1.5 text-xs whitespace-pre-wrap", m.direction === "outbound" ? "bg-brand/10" : "border bg-background")}>{m.body}</div>
              <span className="mt-0.5 px-1 text-[10px] text-muted-foreground">
                {m.direction === "outbound" ? (d.senderName ?? "You") : first} · {formatDistanceToNowStrict(new Date(m.sent_at), { addSuffix: true })}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
