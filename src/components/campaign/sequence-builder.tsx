"use client";
import { createContext, useContext } from "react";
import { ArrowDown, ArrowUp, AtSign, Clock, Eye, FileText, Forward, Mail, MailPlus, MessageSquare, Plus, Sparkles, Trash2, UserPlus } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { SpintaxEditor } from "@/components/spintax-editor";
import { Field } from "@/components/forms";
import { AI_WRITABLE, EMAIL_SUBJECT_MAX, STEP_LABEL, type AiMode, type SequenceIssue, type StepInput } from "@/lib/campaigns/sequence";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { waitsForConnection, type StepTrack } from "@/lib/campaigns/triggers";
import type { StepAction, Template } from "@/lib/db/types";
import type { ProspectVariables } from "@/lib/personalization";
import { DEFAULT_AIMFOX_KEY_ENV, FOXAIM_HANDOFF, handoffConfig, type HandoffTarget } from "@/lib/handoffs/shared";
import { DEFAULT_INSTANTLY_KEY_ENV } from "@/lib/instantly/step";
import { Checkbox } from "@/components/ui/checkbox";
import type { SenderMode } from "@/lib/campaigns/step-senders";

/** The campaign's senders, for limiting trigger steps to some of them. */
export const StepSendersContext = createContext<{ id: string; name: string }[]>([]);

const ICON: Record<StepAction, React.ComponentType<{ className?: string }>> = { connection_request: UserPlus, message: MessageSquare, profile_visit: Eye, inmail: Mail, email: AtSign, handoff: Forward, instantly: MailPlus };
const HELP: Record<StepAction, string> = {
  connection_request: "Sends an invitation. The note is optional (max 300 characters; 200 on free LinkedIn accounts).",
  message: "Sent once the prospect is a 1st-degree connection. The first step after the invitation waits for them to accept and its delay counts from then; later steps count from the previous step.",
  profile_visit: "Views the prospect's profile so they get a visit notification.",
  inmail: "Requires InMail credits (Premium, Sales Navigator or Recruiter). Skipped for prospects who can't receive InMail.",
  email: "Sent from your connected mailbox. Prospects without an email address skip this step.",
  handoff: "Contacts no one. Queues the lead on the Hand-offs page (and Slack, if set up) for you to approve; approved leads are added to another FoxAim campaign (any workspace of your company you manage, e.g. the hiring manager's own) or to an Aimfox campaign. Put it in “When they accept” with a short wait: anyone who replies first stops the steps and is never handed off.",
  instantly: "Contacts no one on LinkedIn. Adds the lead to an Instantly campaign, which sends the emails. Several campaign IDs split leads evenly (A/B). Leads without an email wait here until one is added. Put it in “If not accepted”.",
};

/** What the first step's wait counts from, on each trigger's steps. */
const START_LABEL: Record<Exclude<StepTrack, "main">, string> = {
  accepted: "after they accept",
  not_accepted: "after the invitation times out",
  linkedin_reply: "after their LinkedIn reply",
  email_reply: "after their email reply",
  intent_interested: "after the reply",
  intent_question: "after the reply",
  intent_not_now: "after the reply, or on the date they mention",
  intent_referral: "after the reply",
  intent_not_interested: "after the reply",
};
const FIRST_DELAY: Record<StepTrack, number> = {
  main: 0, accepted: 0, not_accepted: 0, linkedin_reply: 60, email_reply: 60,
  intent_interested: 60, intent_question: 60, intent_not_now: 60 * 24 * 30, intent_referral: 60, intent_not_interested: 60 * 24,
};

export function SequenceBuilder({
  steps, onChange, templates, customFields, issues, locked, lockedReach, sample, emailSender, track = "main", acceptBranch = false, handoffTargets = [],
}: {
  /** FoxAim campaigns a hand-off step may target. */
  handoffTargets?: HandoffTarget[];
  steps: StepInput[];
  onChange: (s: StepInput[]) => void;
  templates: Template[];
  customFields: string[];
  issues: SequenceIssue[];
  locked: boolean;
  /** When locked: how many prospects on these steps would still reach a new last step. */
  lockedReach?: { active: number; finished: number };
  sample?: ProspectVariables;
  emailSender?: string | null;
  /** Which part of the campaign these steps belong to (main sequence or a trigger). */
  track?: StepTrack;
  /** Main track only: acceptance branches to the "When they accept" steps. */
  acceptBranch?: boolean;
}) {
  const update = (i: number, patch: Partial<StepInput>) => onChange(steps.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const campaignSenders = useContext(StepSendersContext);
  const move = (i: number, dir: -1 | 1) => {
    const next = [...steps];
    [next[i], next[i + dir]] = [next[i + dir], next[i]];
    onChange(next);
  };
  const hasInvite = steps.some((s) => s.action === "connection_request");
  const isMain = track === "main";
  const canInvite = isMain || track === "linkedin_reply" || track === "email_reply";
  // An email right after the invitation defaults to "as soon as they accept".
  const defaultDelay = (action: StepAction) =>
    action === "handoff" ? 30 : !steps.length ? FIRST_DELAY[track] : action === "email" && steps[steps.length - 1].action === "connection_request" && !acceptBranch ? 0 : 60 * 24 * 2;
  const add = (action: StepAction) =>
    onChange([...steps, { action, delay_minutes: action === "instantly" && !steps.length ? FIRST_DELAY[track] : defaultDelay(action), body: "", subject: action === "handoff" ? FOXAIM_HANDOFF : action === "instantly" ? DEFAULT_INSTANTLY_KEY_ENV : null, template_id: null, track }]);
  const waitsHere = (a: StepAction) => isMain && hasInvite && waitsForConnection(a, "main", { on_accept: acceptBranch ? "branch" : "continue" });
  // Only the first step after the invitation waits for acceptance; once it has run the
  // prospect is connected, so every later step's delay counts from the step before it.
  const inviteIndex = steps.findIndex((s) => s.action === "connection_request");
  const acceptWaitIndex = inviteIndex < 0 ? -1 : steps.findIndex((s, j) => j > inviteIndex && waitsHere(s.action));

  return (
    <div className="space-y-0">
      {locked && (
        <p className="mb-4 rounded-lg border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          Prospects are already on these steps: you can edit messages and delays and add steps at the end, but not remove or reorder saved steps.
          {lockedReach && ` New steps reach the ${lockedReach.active.toLocaleString()} prospect${lockedReach.active === 1 ? "" : "s"} still on them${lockedReach.finished ? `; the ${lockedReach.finished.toLocaleString()} who already finished won't get them` : ""}.`}
        </p>
      )}
      {!isMain && steps.length === 0 && <p className="mb-2 pl-10 text-xs text-muted-foreground">No steps yet.</p>}
      {steps.map((s, i) => {
        const Icon = ICON[s.action];
        const stepIssues = issues.filter((x) => x.step === i + 1);
        const days = Math.floor(s.delay_minutes / 1440);
        const hours = Math.floor((s.delay_minutes % 1440) / 60);
        const minutes = s.delay_minutes % 60;
        return (
          <div key={s.id ?? `new-${i}`} className="relative pl-10">
            <div className="absolute top-0 bottom-0 left-[15px] w-px bg-border" />
            {(i > 0 || !isMain) && (
              <div className="relative flex flex-wrap items-center gap-2 py-3 text-xs text-muted-foreground">
                <Clock className="absolute -left-[33px] size-4 rounded-full bg-background p-0.5" />
                Wait
                <Input type="number" min={0} max={365} value={days} onChange={(e) => update(i, { delay_minutes: Math.max(0, Number(e.target.value)) * 1440 + hours * 60 + minutes })} className="h-7 w-16" aria-label="Days" /> days
                <Input type="number" min={0} max={23} value={hours} onChange={(e) => update(i, { delay_minutes: days * 1440 + Math.min(23, Math.max(0, Number(e.target.value))) * 60 + minutes })} className="h-7 w-16" aria-label="Hours" /> hours
                {(s.action === "handoff" || minutes > 0) && (
                  <><Input type="number" min={0} max={59} value={minutes} onChange={(e) => update(i, { delay_minutes: days * 1440 + hours * 60 + Math.min(59, Math.max(0, Number(e.target.value))) })} className="h-7 w-16" aria-label="Minutes" /> minutes</>
                )}
                {!isMain && i === 0 && <span>{START_LABEL[track as Exclude<StepTrack, "main">]}{s.delay_minutes === 0 ? " (right away)" : ""}</span>}
                {i === acceptWaitIndex ? <span>{s.delay_minutes === 0 && s.action === "email" ? "· sent as soon as the connection is accepted" : "after the connection is accepted"}</span> : i > 0 && <span>after the previous step</span>}
              </div>
            )}
            <div className={cn("relative rounded-xl border bg-card", stepIssues.some((x) => x.level === "error") && "border-destructive/50")}>
              <div className="absolute top-3.5 -left-10 grid size-8 place-items-center rounded-full border bg-background text-xs font-semibold">{i + 1}</div>
              <div className="flex items-center gap-2 border-b px-4 py-2.5">
                <Icon className="size-4 text-brand" />
                <span className="text-sm font-medium">{STEP_LABEL[s.action]}</span>
                {s.ai_mode && <span className="inline-flex items-center gap-1 rounded-full bg-brand/10 px-2 py-0.5 text-[11px] font-medium text-brand"><Sparkles className="size-3" /> AI</span>}
                <div className="ml-auto flex items-center gap-0.5">
                  {s.action !== "profile_visit" && s.action !== "handoff" && s.action !== "instantly" && !s.ai_mode && templates.length > 0 && (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild><Button variant="ghost" size="xs"><FileText /> Insert template</Button></DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="max-h-80 w-72 overflow-y-auto">
                        {templates.map((t) => (
                          <div key={t.id}>
                            <DropdownMenuItem onSelect={() => update(i, { body: t.body, subject: t.subject ?? s.subject, template_id: t.id })}>
                              <span className="truncate">{t.name}</span>
                            </DropdownMenuItem>
                            {t.variations.map((v, vi) => (
                              <DropdownMenuItem key={vi} className="pl-6 text-xs text-muted-foreground" onSelect={() => update(i, { body: v, subject: t.subject ?? s.subject, template_id: t.id })}>Variation {vi + 2}</DropdownMenuItem>
                            ))}
                          </div>
                        ))}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                  {(!locked || !s.id) && (
                    <>
                      {/* On a live track only the new, unsaved steps at the end can move or be removed. */}
                      <Button variant="ghost" size="icon-xs" disabled={i === 0 || (locked && Boolean(steps[i - 1]?.id))} onClick={() => move(i, -1)} aria-label="Move up"><ArrowUp /></Button>
                      <Button variant="ghost" size="icon-xs" disabled={i === steps.length - 1} onClick={() => move(i, 1)} aria-label="Move down"><ArrowDown /></Button>
                      <Button variant="ghost" size="icon-xs" className="hover:text-destructive" onClick={() => onChange(steps.filter((_, j) => j !== i))} aria-label="Remove step"><Trash2 /></Button>
                    </>
                  )}
                </div>
              </div>
              <div className="space-y-3 p-4">
                <p className="text-xs text-muted-foreground">{HELP[s.action]}</p>
                {s.action === "email" && <p className="text-xs">From: <span className="font-medium">{emailSender ?? "choose a mailbox in the Senders step"}</span> · To: the prospect&apos;s email address</p>}
                {AI_WRITABLE.includes(s.action) && (
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-muted-foreground">Written by</span>
                    <Select value={s.ai_mode ?? "template"} onValueChange={(v) => update(i, { ai_mode: v === "template" ? null : (v as AiMode) })}>
                      <SelectTrigger size="sm" className="w-80"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="template">You (template with variables)</SelectItem>
                        <SelectItem value="review">AI (you review every draft before it&apos;s sent)</SelectItem>
                        <SelectItem value="smart">RecruiterBrain picks the play: pitch, check in, ask for referrals, wait or skip (you review every draft)</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                )}
                {s.ai_mode && s.action !== "handoff" ? (
                  <div className="space-y-1.5">
                    <Textarea
                      value={s.body}
                      onChange={(e) => update(i, { body: e.target.value, template_id: null })}
                      rows={4}
                      maxLength={4000}
                      aria-label="Instructions for the AI"
                      placeholder={s.ai_mode === "smart"
                        ? "What is this step for? e.g. They just accepted. Pitch the Staff Engineer role if the timing fits; if they just started somewhere, check in with no ask; if they're not a fit, ask who they'd recommend."
                        : "What should this message do? e.g. Thank them for connecting, say we help recruiting teams book more interviews, and ask if a 15 minute call next week works. Our calendar: https://cal.example.com/alex"}
                    />
                    <p className="text-[11px] text-muted-foreground">
                      The AI writes a message for each prospect from these instructions, your workspace AI knowledge (Settings), this campaign&apos;s context (Details step), their full LinkedIn profile and work history, the team&apos;s past outreach to them and the conversation so far. It only uses facts you give it and never uses em dashes. Every draft waits on the Drafts page for you to approve, edit or discard.
                    </p>
                    {s.ai_mode === "smart" && (
                      <p className="text-[11px] text-muted-foreground">
                        First it picks a play for each person and tells you why: <span className="font-medium">pitch</span>, <span className="font-medium">check in</span> (no ask, e.g. they just started a job), <span className="font-medium">ask for referrals</span>, <span className="font-medium">wait</span> (looks again on a date it sets, or sooner if they change jobs or hit a work anniversary) or <span className="font-medium">skip</span>. It learns from which plays get replies. You can change the play on any draft, and send a message anyway to anyone it held back.
                      </p>
                    )}
                  </div>
                ) : (s.action === "inmail" || s.action === "email") && (
                  <Field label="Subject" hint={s.action === "email" ? "Supports {{variables}} and spintax." : undefined}>
                    <Input value={s.subject ?? ""} maxLength={s.action === "email" ? EMAIL_SUBJECT_MAX : undefined} onChange={(e) => update(i, { subject: e.target.value })} placeholder={s.action === "email" ? "Great to connect, {{first_name}}" : undefined} />
                  </Field>
                )}
                {s.action === "handoff" && (
                  <Field label="Hand off to">
                    <Select
                      value={handoffConfig(s).provider}
                      onValueChange={(v) => update(i, v === "foxaim" ? { subject: FOXAIM_HANDOFF, body: "", template_id: null } : { subject: DEFAULT_AIMFOX_KEY_ENV, body: "", template_id: null })}
                    >
                      <SelectTrigger size="sm" className="w-64"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="foxaim">A FoxAim campaign</SelectItem>
                        <SelectItem value="aimfox">An Aimfox campaign</SelectItem>
                      </SelectContent>
                    </Select>
                  </Field>
                )}
                {s.action === "handoff" && handoffConfig(s).provider === "foxaim" && (
                  <Field label="FoxAim campaign" hint="Approved leads join this campaign and its own senders take over (e.g. the hiring manager's account). Their SDR's name is available as {{sdr_name}}.">
                    <Select value={s.body || undefined} onValueChange={(v) => update(i, { body: v, template_id: null })}>
                      <SelectTrigger size="sm" className="w-full max-w-md"><SelectValue placeholder={handoffTargets.length ? "Choose a campaign" : "No other open campaigns you manage"} /></SelectTrigger>
                      <SelectContent>
                        {s.body && !handoffTargets.some((t) => t.id === s.body) && <SelectItem value={s.body}>Campaign {s.body.slice(0, 8)} (not one you manage)</SelectItem>}
                        {handoffTargets.map((t) => (
                          <SelectItem key={t.id} value={t.id}>{t.name} · {t.workspace}{t.status === "active" ? "" : ` (${t.status})`}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                )}
                {s.action === "handoff" && handoffConfig(s).provider === "aimfox" && (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="Aimfox campaign ID" hint="From the campaign's URL in Aimfox.">
                      <Input value={s.body} onChange={(e) => update(i, { body: e.target.value.trim(), template_id: null })} placeholder="5c9098ed-d7df-402f-85e0-f7a635c35c86" />
                    </Field>
                    <Field label="API key variable" hint="Name of the server environment variable holding the Aimfox API key (never the key itself).">
                      <Input value={s.subject ?? ""} onChange={(e) => update(i, { subject: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, "") })} placeholder={DEFAULT_AIMFOX_KEY_ENV} />
                    </Field>
                  </div>
                )}
                {s.action === "handoff" && (
                  <div className="space-y-2 rounded-lg border border-dashed p-3">
                    <label className="flex items-start gap-2 text-sm">
                      <Checkbox className="mt-0.5" checked={s.ai_mode === "smart"} onCheckedChange={(v) => update(i, { ai_mode: v === true ? "smart" : null, ai_instructions: v === true ? s.ai_instructions ?? null : null, owner_campaign_id: v === true ? s.owner_campaign_id ?? null : null })} />
                      <span>
                        <span className="font-medium">RecruiterBrain checks first</span>
                        <span className="block text-xs text-muted-foreground">
                          Before queueing each lead, RecruiterBrain reads their LinkedIn profile, work history and the team&apos;s past outreach, then picks a play and tells you why: <span className="font-medium">hand off</span> for the pitch, <span className="font-medium">check in</span> (no ask, e.g. they just started a job) or <span className="font-medium">ask for referrals</span> as a draft from the same sender for you to review, <span className="font-medium">wait</span> (looks again on a date it sets, or sooner if they change jobs) or <span className="font-medium">skip</span>. With a relationship owner, check-ins, referral asks and waits go to that campaign instead.
                        </span>
                      </span>
                    </label>
                    {s.ai_mode === "smart" && (
                      <Field
                        label="Relationship owner (optional)"
                        hint="Leads the AI keeps warm (check in, ask for referrals, wait) are queued for this campaign instead of staying with the SDR, e.g. your own campaign that connects from your account first. Its AI sees why they came. Pitches still go to the campaign above."
                      >
                        <Select value={s.owner_campaign_id ?? "none"} onValueChange={(v) => update(i, { owner_campaign_id: v === "none" ? null : v })}>
                          <SelectTrigger size="sm" className="w-full max-w-md"><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="none">None: the same sender drafts or waits</SelectItem>
                            {s.owner_campaign_id && !handoffTargets.some((t) => t.id === s.owner_campaign_id) && <SelectItem value={s.owner_campaign_id}>Campaign {s.owner_campaign_id.slice(0, 8)} (not one you manage)</SelectItem>}
                            {handoffTargets.filter((t) => !(handoffConfig(s).provider === "foxaim" && t.id === s.body)).map((t) => (
                              <SelectItem key={t.id} value={t.id}>{t.name} · {t.workspace}{t.status === "active" ? "" : ` (${t.status})`}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </Field>
                    )}
                    {s.ai_mode === "smart" && (
                      <Textarea
                        value={s.ai_instructions ?? ""}
                        onChange={(e) => update(i, { ai_instructions: e.target.value })}
                        rows={3}
                        maxLength={4000}
                        aria-label="Guidance for RecruiterBrain"
                        placeholder="Optional guidance, e.g. Hand off anyone open to a move. If they started a new role in the last year, check in and congratulate them. If they're not technical enough for the role, ask who they'd recommend."
                      />
                    )}
                  </div>
                )}
                {s.action === "instantly" && (
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="Instantly campaign ID(s)" hint="From the campaign's URL in Instantly. Two or more (one per line) split leads evenly for an A/B test.">
                      <Textarea rows={2} value={s.body} onChange={(e) => update(i, { body: e.target.value, template_id: null })} placeholder="92e76c4d-b338-4a6d-a7c9-0fcd6e9b4640" />
                    </Field>
                    <Field label="API key variable" hint="Name of the server environment variable holding the Instantly API key (never the key itself).">
                      <Input value={s.subject ?? ""} onChange={(e) => update(i, { subject: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, "") })} placeholder={DEFAULT_INSTANTLY_KEY_ENV} />
                    </Field>
                  </div>
                )}
                {s.action !== "profile_visit" && s.action !== "handoff" && s.action !== "instantly" && !s.ai_mode && (
                  <SpintaxEditor
                    value={s.body}
                    onChange={(body) => update(i, { body, template_id: null })}
                    customFields={customFields}
                    maxLength={s.action === "connection_request" ? 300 : undefined}
                    rows={s.action === "connection_request" ? 4 : 6}
                    placeholder={s.action === "connection_request" ? "Optional note…" : undefined}
                    sample={sample}
                  />
                )}
                {!isMain && (campaignSenders.length > 1 || s.sender_mode) && (
                  <SenderLimit
                    mode={s.sender_mode ?? null}
                    ids={s.sender_ids ?? []}
                    senders={campaignSenders}
                    onChange={(sender_mode, sender_ids) => update(i, { sender_mode, sender_ids })}
                  />
                )}
                {stepIssues.map((x, k) => <p key={k} className={cn("text-xs", x.level === "error" ? "text-destructive" : "text-warning")}>{x.message}</p>)}
              </div>
            </div>
          </div>
        );
      })}
      <div className="relative pt-4 pl-10">
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button variant="outline"><Plus /> Add step</Button></DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuLabel className="text-xs text-muted-foreground">Actions</DropdownMenuLabel>
            {(Object.keys(STEP_LABEL) as StepAction[]).map((a) => {
              const I = ICON[a];
              return <DropdownMenuItem key={a} disabled={a === "connection_request" && (hasInvite || !canInvite)} onSelect={() => add(a)}><I className="size-4" /> {STEP_LABEL[a]}</DropdownMenuItem>;
            })}
            <DropdownMenuSeparator />
            <p className="max-w-56 px-2 py-1 text-[11px] text-muted-foreground">Profile visits and InMail run only when Unipile reports the account supports them. Email steps need a connected mailbox.</p>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}

/** "Runs for": every sender, only some, or all but some. Leads of other senders skip the step. */
function SenderLimit({ mode, ids, senders, onChange }: { mode: SenderMode | null; ids: string[]; senders: { id: string; name: string }[]; onChange: (mode: SenderMode | null, ids: string[]) => void }) {
  // Accounts the step names that no longer send in this campaign stay listed, so they can be unticked.
  const options = [...senders, ...ids.filter((id) => !senders.some((x) => x.id === id)).map((id) => ({ id, name: "Former sender" }))];
  const toggle = (id: string, on: boolean) => onChange(mode, on ? [...ids, id] : ids.filter((x) => x !== id));
  return (
    <div className="space-y-2 rounded-lg border bg-muted/30 p-3">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-muted-foreground">Runs for</span>
        <Select value={mode ?? "all"} onValueChange={(v) => onChange(v === "all" ? null : (v as SenderMode), v === "all" ? [] : ids)}>
          <SelectTrigger size="sm" className="w-56"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All senders</SelectItem>
            <SelectItem value="only">Only these senders</SelectItem>
            <SelectItem value="except">All senders except</SelectItem>
          </SelectContent>
        </Select>
      </div>
      {mode && (
        <>
          <div className="flex flex-wrap gap-x-4 gap-y-1.5">
            {options.map((x) => (
              <label key={x.id} className="flex items-center gap-1.5 text-xs">
                <Checkbox checked={ids.includes(x.id)} onCheckedChange={(v) => toggle(x.id, v === true)} />
                {x.name}
              </label>
            ))}
          </div>
          <p className="text-[11px] text-muted-foreground">Leads of other senders skip this step. A step&apos;s wait counts from the last step that ran for the lead, or from the trigger.</p>
        </>
      )}
    </div>
  );
}
