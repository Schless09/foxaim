"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { AlertTriangle, ArrowLeft, AtSign, Check, Rocket, Shuffle, UserRoundCheck, Hand } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Field, FormError } from "@/components/forms";
import { DayPicker } from "@/components/day-picker";
import { AccountStatusBadge } from "@/components/status";
import { PersonAvatar } from "@/components/person-avatar";
import { ImportWizard } from "@/components/import-wizard";
import { SequenceBuilder, StepSendersContext } from "./sequence-builder";
import { AudiencePicker } from "./audience-picker";
import { AUDIENCE_LABEL, AUDIENCE_REQUIRED } from "@/lib/campaigns/audience";
import { TriggersPanel } from "./triggers-panel";
import { COMMON_TIMEZONES } from "@/lib/engine/window";
import { issueLabel, validateCampaign, STEP_LABEL, type StepInput } from "@/lib/campaigns/sequence";
import { INTENT_LABEL, isTrackActive, REPLY_INTENTS, ROUTE_OPTIONS, routeFor, type ReplyRoutes } from "@/lib/campaigns/intents";
import { describeTriggers, STEP_TRACKS, stepsForTrack, trackOf, triggersOf, TRACK_LABEL, type CampaignTriggers, type StepTrack } from "@/lib/campaigns/triggers";
import { estimateWorkload } from "@/lib/campaigns/assignment";
import { extractVariables, missingVariablesFor, SAMPLE_PROSPECT, STANDARD_VARIABLES, type ProspectVariables } from "@/lib/personalization";
import type { AccountSettings, Campaign, CampaignStep, EmailAccount, LinkedInAccount, Template } from "@/lib/db/types";
import { addExistingProspects, launchCampaign, loadReviewSample, saveCampaignDetails, saveSteps, setCampaignEmailAccount, setCampaignOwners, setCampaignSenders } from "@/app/(app)/campaigns/actions";
import { SpintaxEditor } from "@/components/spintax-editor";
import { nameFilledFromProfile } from "@/lib/engine/profile-names";

const STEPS = ["Details", "Senders", "Prospects", "Sequence", "Review & launch"];

import type { ProspectGroup, SampleProspect } from "@/lib/campaigns/builder-data";

type Props = {
  initialStep: number;
  campaign: Campaign;
  steps: CampaignStep[];
  senderIds: string[];
  ownerIds: string[];
  accounts: LinkedInAccount[];
  emailAccounts: EmailAccount[];
  settings: AccountSettings[];
  templates: Template[];
  tags: { id: string; name: string }[];
  /** Prospect counts by track, status and sender. */
  prospectGroups: ProspectGroup[];
  customFields: string[];
  /** FoxAim campaigns a hand-off step may target. */
  handoffTargets?: import("@/lib/handoffs/shared").HandoffTarget[];
  /** One prospect for message previews; the review step loads a larger sample itself. */
  previewSample: SampleProspect[];
  aiMode: "gemini" | "claude" | "mock" | "off";
  draftMode: "openai" | "mock" | "off";
};

const toLocalInput = (iso: string | null) => (iso ? new Date(new Date(iso).getTime() - new Date(iso).getTimezoneOffset() * 60000).toISOString().slice(0, 16) : "");
const fromLocalInput = (v: string) => (v ? new Date(v).toISOString() : null);

export function CampaignBuilder(p: Props) {
  const router = useRouter();
  const [step, setStep] = useState(p.initialStep);
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);

  const [details, setDetails] = useState({
    name: p.campaign.name,
    audience: p.campaign.audience,
    description: p.campaign.description ?? "",
    ai_brief: p.campaign.ai_brief ?? "",
    start_at: toLocalInput(p.campaign.start_at),
    end_at: toLocalInput(p.campaign.end_at),
    timezone: p.campaign.timezone,
    working_days: p.campaign.working_days,
    window_start: p.campaign.window_start.slice(0, 5),
    window_end: p.campaign.window_end.slice(0, 5),
    assignment_mode: p.campaign.assignment_mode,
    missing_variable_policy: p.campaign.missing_variable_policy,
    variable_fallbacks: p.campaign.variable_fallbacks ?? {},
  });
  const [senders, setSenders] = useState<string[]>(p.senderIds);
  const [owners, setOwners] = useState<string[]>(p.ownerIds);
  const [ownerNote, setOwnerNote] = useState(p.campaign.owner_note ?? "");
  const [emailAccountId, setEmailAccountId] = useState<string | null>(p.campaign.email_account_id ?? null);
  const [steps, setSteps] = useState<StepInput[]>(p.steps.map((s) => ({ id: s.id, action: s.action, delay_minutes: s.delay_minutes, body: s.body, subject: s.subject, template_id: s.template_id, track: trackOf(s), ai_mode: s.ai_mode ?? null, ai_instructions: s.ai_instructions ?? null, owner_campaign_id: s.owner_campaign_id ?? null, sender_mode: s.sender_mode ?? null, sender_ids: s.sender_ids ?? [] })));
  const [triggers, setTriggers] = useState<CampaignTriggers>(triggersOf(p.campaign));
  const stepsFor = (t: StepTrack) => stepsForTrack(steps, t);
  const setStepsFor = (t: StepTrack, list: StepInput[]) => setSteps(STEP_TRACKS.flatMap((x) => (x === t ? list.map((s) => ({ ...s, track: t })) : stepsForTrack(steps, x))));
  const mainSteps = stepsFor("main");
  const [existingTag, setExistingTag] = useState<string>("all");

  const selectedAccounts = p.accounts.filter((a) => senders.includes(a.id));
  const anyInmail = selectedAccounts.some((a) => a.can_send_inmail);
  const stepSenders = selectedAccounts.map((a) => ({ id: a.id, name: a.display_name ?? "Account" }));
  const issues = validateCampaign(steps, triggers, { anySenderCanInmail: anyInmail, hasEmailAccount: Boolean(emailAccountId), aiDrafting: p.draftMode !== "off", senderNames: Object.fromEntries(stepSenders.map((x) => [x.id, x.name])) });
  const hasEmailStep = steps.some((s) => s.action === "email" && (trackOf(s) === "main" || isTrackActive(triggers, trackOf(s))));
  const mailbox = p.emailAccounts.find((m) => m.id === emailAccountId) ?? null;
  const live = p.campaign.status !== "draft";
  const groups = p.prospectGroups;
  const sumOf = (list: ProspectGroup[]) => list.reduce((n, g) => n + g.n, 0);
  const totalProspects = sumOf(groups);
  const lockedTracks = Object.fromEntries(
    STEP_TRACKS.map((t) => [t, live && groups.some((x) => x.n > 0 && x.track === t && (t !== "main" || !["pending", "unassigned"].includes(x.status)))]),
  ) as Record<StepTrack, boolean>;
  // Who a step added at the end of a live track would still reach.
  const lockedReach = Object.fromEntries(
    STEP_TRACKS.map((t) => {
      const on = groups.filter((x) => x.track === t);
      return [t, { active: sumOf(on.filter((x) => ["pending", "in_progress", "waiting_connection", "paused"].includes(x.status))), finished: sumOf(on.filter((x) => x.status === "completed")) }];
    }),
  ) as Record<StepTrack, { active: number; finished: number }>;
  const firstSample: ProspectVariables = p.previewSample[0] ? { ...p.previewSample[0], custom: p.previewSample[0].custom } : SAMPLE_PROSPECT;

  // The review step's sample (up to 1,000 prospects) is loaded only while that step is open,
  // and again each time it opens, since prospects may have been imported in between.
  const [sample, setSample] = useState<SampleProspect[] | null>(null);
  useEffect(() => {
    if (step !== 5) return;
    let cancelled = false;
    loadReviewSample({ id: p.campaign.id }).then((r) => {
      if (!cancelled) setSample(r.ok ? r.data : []);
    });
    return () => {
      cancelled = true;
      setSample(null);
    };
  }, [step, p.campaign.id]);

  // What the server last saw, per part, so moving between steps only saves what changed.
  // Every save revalidates and re-renders this whole page, so skipping no-op saves matters.
  const detailsPayload = () => ({ id: p.campaign.id, ...details, audience: details.audience, description: details.description || null, start_at: fromLocalInput(details.start_at), end_at: fromLocalInput(details.end_at) });
  const stepsPayload = () => ({ id: p.campaign.id, steps: steps.map((s) => ({ ...s, track: trackOf(s) })), triggers });
  const saved = useRef({
    details: JSON.stringify(detailsPayload()),
    senders: JSON.stringify(p.senderIds),
    owners: JSON.stringify([p.ownerIds, p.campaign.owner_note ?? ""]),
    email: p.campaign.email_account_id ?? null,
    steps: JSON.stringify(stepsPayload()),
  });

  const save = async (which: number): Promise<boolean> => {
    setError(null);
    const last = saved.current;
    let r: { ok: boolean; error?: string } = { ok: true };
    if (which === 1 || which === 2) {
      if (!details.audience) {
        setError(AUDIENCE_REQUIRED);
        return false;
      }
      const d = detailsPayload();
      const key = JSON.stringify(d);
      if (key !== last.details) {
        r = await saveCampaignDetails({ ...d, audience: details.audience });
        if (r.ok) last.details = key;
      }
    }
    if (r.ok && which === 2) {
      const sendersKey = JSON.stringify(senders);
      if (sendersKey !== last.senders) {
        r = await setCampaignSenders({ id: p.campaign.id, accountIds: senders });
        if (r.ok) last.senders = sendersKey;
      }
      const ownersKey = JSON.stringify([owners, ownerNote]);
      if (r.ok && ownersKey !== last.owners) {
        r = await setCampaignOwners({ id: p.campaign.id, accountIds: owners, owner_note: ownerNote });
        if (r.ok) last.owners = ownersKey;
      }
      if (r.ok && emailAccountId !== last.email) {
        r = await setCampaignEmailAccount({ id: p.campaign.id, emailAccountId });
        if (r.ok) last.email = emailAccountId;
      }
    } else if (which === 4) {
      const payload = stepsPayload();
      const key = JSON.stringify(payload);
      if (key !== last.steps) {
        r = await saveSteps(payload);
        if (r.ok) last.steps = key;
      }
    }
    if (!r.ok) setError(r.error ?? "Could not save");
    return r.ok;
  };

  const go = (target: number) =>
    start(async () => {
      if (target === step) return;
      if (await save(step)) {
        setStep(target);
        // Shallow URL update: keeps ?step= for reloads without re-rendering the page on the
        // server. Saves above already revalidate it, so no router.refresh() is needed.
        window.history.replaceState(null, "", `/campaigns/${p.campaign.id}/edit?step=${target}`);
      }
    });

  const launch = () =>
    start(async () => {
      if (!(await save(4))) return;
      const r = await launchCampaign({ id: p.campaign.id });
      if (!r.ok) return setError(r.error);
      toast.success(p.campaign.status === "paused" ? "Campaign resumed" : "Campaign launched");
      router.push(`/campaigns/${p.campaign.id}`);
    });

  // ---------------- review computations
  const assignedCounts = new Map<string, number>();
  groups.forEach((x) => x.assigned && assignedCounts.set(x.assigned, (assignedCounts.get(x.assigned) ?? 0) + x.n));
  const unassigned = sumOf(groups.filter((x) => !x.assigned));
  const workload = estimateWorkload({
    prospects: totalProspects,
    stepsPerProspect: mainSteps.length,
    hasConnectionStep: mainSteps.some((s) => s.action === "connection_request"),
    senders: selectedAccounts.filter((a) => a.status === "running" && !a.is_paused).map((a) => {
      const s = p.settings.find((x) => x.account_id === a.id);
      return { dailyActionCeiling: s?.daily_action_limit ?? 0, dailyInviteCeiling: s?.daily_invite_limit ?? 0 };
    }),
  });
  const usedVars = [...new Set(steps.filter((s) => !s.ai_mode).flatMap((s) => extractVariables(`${s.body} ${s.subject ?? ""}`)))];
  const missingStats = usedVars
    .map((v) => ({ v, missing: (sample ?? []).filter((s) => missingVariablesFor(`{{${v}}}`, s).length > 0).length }))
    .filter((x) => x.missing > 0);
  const warnings: string[] = [];
  if (selectedAccounts.length === 0) warnings.push("No sender accounts selected.");
  selectedAccounts.filter((a) => a.status !== "running").forEach((a) => warnings.push(`${a.display_name ?? "An account"} is ${a.status}. It won't send until reconnected.`));
  selectedAccounts.filter((a) => a.is_paused).forEach((a) => warnings.push(`${a.display_name ?? "An account"} is paused.`));
  if (totalProspects === 0) warnings.push("No prospects in this campaign yet.");
  if (details.assignment_mode === "manual" && unassigned > 0) warnings.push(`${unassigned} prospects have no sender assigned and won't be contacted until you assign them.`);
  issues.filter((i) => i.level === "warning").forEach((i) => warnings.push(issueLabel(i)));
  if (hasEmailStep && mailbox && (mailbox.status !== "running" || mailbox.is_paused)) warnings.push(`${mailbox.email_address ?? "The email account"} is ${mailbox.is_paused ? "paused" : mailbox.status}. Emails wait until it's healthy again.`);
  const sampleSize = sample?.length ?? 0;
  const noEmail = (sample ?? []).filter((x) => !x.email?.trim()).length;
  if (hasEmailStep && noEmail > 0) warnings.push(`${noEmail} of ${sampleSize} sampled prospects have no email address: they skip the email step (unless their LinkedIn profile shares one) and continue the sequence.`);
  missingStats.forEach((m) => warnings.push(nameFilledFromProfile(m.v, steps) ? `{{${m.v}}} is empty for ${m.missing} of ${sampleSize} sampled prospects: it will be filled from their LinkedIn profile when the step is sent.` : `{{${m.v}}} is empty for ${m.missing} of ${sampleSize} sampled prospects: they will be ${details.missing_variable_policy === "fallback" && details.variable_fallbacks[m.v] ? `sent the fallback “${details.variable_fallbacks[m.v]}”` : "skipped"}.`));
  const blocking = issues.filter((i) => i.level === "error");
  const canLaunch = blocking.length === 0 && selectedAccounts.some((a) => a.status === "running" && !a.is_paused) && totalProspects > 0;

  return (
    <div className="mx-auto w-full max-w-none px-4 py-8 sm:px-8">
      <div className="mb-6 flex items-center gap-3">
        <Button variant="ghost" size="icon-sm" asChild><Link href={p.campaign.status === "draft" ? "/campaigns" : `/campaigns/${p.campaign.id}`} aria-label="Back"><ArrowLeft /></Link></Button>
        <div className="min-w-0">
          <h1 className="truncate text-lg font-semibold">{details.name || "Untitled campaign"}</h1>
          <p className="text-xs text-muted-foreground">{p.campaign.status === "draft" ? "Draft · changes are saved as you go" : `Editing ${p.campaign.status} campaign`}</p>
        </div>
      </div>

      <ol className="mb-8 grid grid-cols-5 gap-2">
        {STEPS.map((label, i) => {
          const n = i + 1;
          return (
            <li key={label}>
              <button onClick={() => go(n)} disabled={pending} className="group w-full text-left">
                <div className={cn("h-1 rounded-full bg-muted transition-colors", n <= step && "bg-brand")} />
                <span className={cn("mt-2 flex items-center gap-1.5 text-xs font-medium text-muted-foreground", n === step && "text-foreground")}>
                  {n < step ? <Check className="size-3 text-brand" /> : <span className="tabular-nums">{n}.</span>}
                  <span className="hidden sm:inline">{label}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ol>

      <FormError message={error} />

      <div className="mt-4">
        {step === 1 && (
          <div className="grid gap-5">
            <Field label="Campaign name"><Input value={details.name} onChange={(e) => setDetails({ ...details, name: e.target.value })} /></Field>
            <Field label="Who is this campaign for?"><AudiencePicker value={details.audience} onChange={(audience) => setDetails({ ...details, audience })} /></Field>
            <Field label="Description"><Textarea rows={2} value={details.description} onChange={(e) => setDetails({ ...details, description: e.target.value })} placeholder="Who you're targeting and why" /></Field>
            <Field
              label="Campaign context for AI"
              hint={`Needed for AI-suggested replies: without it, replies in this campaign get no AI draft. Used by every AI-written message here, on top of your workspace AI knowledge (Settings); where they disagree, this wins. ${details.ai_brief.length.toLocaleString()} / 20,000`}
            >
              <Textarea
                rows={8}
                maxLength={20000}
                value={details.ai_brief}
                onChange={(e) => setDetails({ ...details, ai_brief: e.target.value })}
                placeholder={"e.g. Recruiting a Senior Backend Engineer (Go, Postgres) for Acme, remote in the US, $180-210k + equity.\nWhy it's interesting: small team, owns the payments platform, Series B.\nWho we want: 5+ years backend, has run production Postgres at scale.\nCall to action: 15 minute intro call with the hiring manager.\n\nPaste the job description below:"}
              />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Start" hint="Leave empty to start as soon as you launch."><Input type="datetime-local" value={details.start_at} onChange={(e) => setDetails({ ...details, start_at: e.target.value })} /></Field>
              <Field label="End (optional)"><Input type="datetime-local" value={details.end_at} onChange={(e) => setDetails({ ...details, end_at: e.target.value })} /></Field>
            </div>
            <div className="space-y-3 rounded-xl border p-4">
              <p className="text-sm font-medium">Sending schedule</p>
              <DayPicker value={details.working_days} onChange={(d) => setDetails({ ...details, working_days: d })} />
              <div className="grid gap-3 sm:grid-cols-3">
                <Field label="From"><Input type="time" value={details.window_start} onChange={(e) => setDetails({ ...details, window_start: e.target.value })} /></Field>
                <Field label="Until"><Input type="time" value={details.window_end} onChange={(e) => setDetails({ ...details, window_end: e.target.value })} /></Field>
                <Field label="Timezone">
                  <Select value={details.timezone} onValueChange={(tz) => setDetails({ ...details, timezone: tz })}>
                    <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                    <SelectContent>{(COMMON_TIMEZONES.includes(details.timezone) ? COMMON_TIMEZONES : [details.timezone, ...COMMON_TIMEZONES]).map((z) => <SelectItem key={z} value={z}>{z}</SelectItem>)}</SelectContent>
                  </Select>
                </Field>
              </div>
              <p className="text-xs text-muted-foreground">Each sender account&apos;s own working hours and limits also apply.</p>
            </div>
            <div className="space-y-4 rounded-xl border p-4">
              <div className="space-y-2">
                <span className="block text-sm font-medium">When a personalization variable is empty</span>
                <Select value={details.missing_variable_policy} onValueChange={(v) => setDetails({ ...details, missing_variable_policy: v as "skip" | "fallback" })}>
                  <SelectTrigger className="w-full sm:w-80"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="skip">Skip the prospect (never send incomplete messages)</SelectItem>
                    <SelectItem value="fallback">Use fallback values below</SelectItem>
                  </SelectContent>
                </Select>
                {details.missing_variable_policy === "fallback" && (
                  <div className="grid gap-2 sm:grid-cols-2">
                    {[...STANDARD_VARIABLES, ...p.customFields].filter((v) => v !== "linkedin_url").map((v) => (
                      <label key={v} className="flex items-center gap-2 text-xs">
                        <code className="w-32 shrink-0 truncate text-muted-foreground">{`{{${v}}}`}</code>
                        <Input className="h-8" value={details.variable_fallbacks[v] ?? ""} placeholder="(skip prospect)" onChange={(e) => setDetails({ ...details, variable_fallbacks: Object.fromEntries(Object.entries({ ...details.variable_fallbacks, [v]: e.target.value }).filter(([, x]) => x)) })} />
                      </label>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {step === 2 && (
          <div className="space-y-5">
            <div>
              <h2 className="text-sm font-medium">Choose sender accounts</h2>
              <p className="text-sm text-muted-foreground">Only the accounts you select here will ever send for this campaign.</p>
            </div>
            {p.accounts.length === 0 ? (
              <div className="rounded-xl border border-dashed p-8 text-center text-sm text-muted-foreground">No LinkedIn accounts connected. <Link href="/accounts" className="font-medium text-foreground underline">Connect one</Link> first.</div>
            ) : (
              <div className="divide-y rounded-xl border">
                {p.accounts.map((a) => {
                  const s = p.settings.find((x) => x.account_id === a.id);
                  const on = senders.includes(a.id);
                  return (
                    <label key={a.id} className={cn("flex cursor-pointer items-center gap-3 px-4 py-3 hover:bg-muted/30", on && "bg-brand/[0.03]")}>
                      <Checkbox checked={on} onCheckedChange={() => setSenders(on ? senders.filter((x) => x !== a.id) : [...senders, a.id])} />
                      <PersonAvatar name={a.display_name} src={a.avatar_url} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2"><span className="truncate text-sm font-medium">{a.display_name ?? a.unipile_account_id}</span><AccountStatusBadge status={a.status} paused={a.is_paused} locked={a.is_locked} /></div>
                        <p className="text-xs text-muted-foreground">{s ? `${s.daily_invite_limit} invites · ${s.daily_message_limit} messages · ${s.daily_action_limit} actions / day` : ""}{a.can_send_inmail ? " · InMail" : ""}</p>
                      </div>
                      {assignedCounts.get(a.id) ? <span className="text-xs text-muted-foreground">{assignedCounts.get(a.id)} assigned</span> : null}
                    </label>
                  );
                })}
              </div>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              {([
                ["round_robin", Shuffle, "Automatic round robin", "Prospects are spread evenly across eligible senders, respecting each account's limits."],
                ["manual", Hand, "Manual assignment", "You choose the sender for each prospect from the campaign's prospect list."],
              ] as const).map(([mode, Icon, title, desc]) => (
                <button key={mode} type="button" onClick={() => setDetails({ ...details, assignment_mode: mode })} className={cn("rounded-xl border p-4 text-left transition-colors hover:bg-muted/30", details.assignment_mode === mode && "border-brand ring-1 ring-brand")}>
                  <Icon className="mb-2 size-4 text-brand" />
                  <p className="text-sm font-medium">{title}</p>
                  <p className="text-xs text-muted-foreground">{desc}</p>
                </button>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">If a sender is later paused or disconnected, its prospects are not moved to other accounts automatically.</p>
            {p.accounts.length > 0 && (
              <div className="space-y-3 rounded-xl border p-4">
                <div>
                  <h2 className="text-sm font-medium">Relationship owners <span className="font-normal text-muted-foreground">(optional)</span></h2>
                  <p className="text-sm text-muted-foreground">People who should own the relationship. From the Unibox you can ask an owner to send their own connection request to someone this campaign reached. With several owners, requests rotate between them.</p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {p.accounts.map((a) => {
                    const on = owners.includes(a.id);
                    return (
                      <label key={a.id} className={cn("flex cursor-pointer items-center gap-2 rounded-full border py-1 pr-3 pl-1.5 text-sm hover:bg-muted/30", on && "border-brand bg-brand/5")}>
                        <Checkbox checked={on} onCheckedChange={() => setOwners(on ? owners.filter((x) => x !== a.id) : [...owners, a.id])} />
                        <PersonAvatar name={a.display_name} src={a.avatar_url} className="size-5" />
                        <span className="truncate">{a.display_name ?? a.unipile_account_id}</span>
                      </label>
                    );
                  })}
                </div>
                {owners.length > 0 && (
                  <Field label="Owner's connection note" hint="Optional. Leave empty to send the request without a note.">
                    <SpintaxEditor value={ownerNote} onChange={setOwnerNote} customFields={p.customFields} maxLength={300} rows={3} placeholder="Optional note…" sample={firstSample} />
                  </Field>
                )}
              </div>
            )}

            <div className="space-y-3 rounded-xl border p-4">
              <div className="flex items-start gap-3">
                <AtSign className="mt-0.5 size-4 shrink-0 text-brand" />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium">Email sender</p>
                  <p className="text-xs text-muted-foreground">Mailbox used by the sequence&apos;s email steps, e.g. a follow-up sent as soon as a prospect accepts your invitation.</p>
                </div>
              </div>
              {p.emailAccounts.length === 0 ? (
                <p className="text-sm text-muted-foreground">No email accounts connected. <Link href="/accounts" className="font-medium text-foreground underline">Connect your work email</Link> to add email steps.</p>
              ) : (
                <Select value={emailAccountId ?? "none"} onValueChange={(v) => setEmailAccountId(v === "none" ? null : v)}>
                  <SelectTrigger className="w-full sm:w-96"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">No email steps</SelectItem>
                    {p.emailAccounts.map((m) => (
                      <SelectItem key={m.id} value={m.id}>
                        {m.email_address ?? m.display_name ?? m.unipile_account_id}
                        {m.status !== "running" ? ` (${m.status})` : m.is_paused ? " (paused)" : ` · ${m.daily_email_limit}/day`}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </div>
          </div>
        )}

        {step === 3 && (
          <div className="space-y-6">
            <div className="flex items-center justify-between rounded-xl border px-4 py-3">
              <div>
                <p className="text-sm font-medium">{totalProspects.toLocaleString()} prospects in this campaign</p>
                <p className="text-xs text-muted-foreground">{unassigned} not yet assigned to a sender{details.assignment_mode === "round_robin" ? " (assigned automatically on launch)" : ""}</p>
              </div>
              {p.campaign.status !== "draft" && <Button variant="outline" size="sm" asChild><Link href={`/campaigns/${p.campaign.id}?tab=prospects`}>Manage prospects</Link></Button>}
            </div>
            <div className="space-y-3">
              <h2 className="text-sm font-medium">Import from CSV</h2>
              <ImportWizard campaignId={p.campaign.id} onDone={() => router.refresh()} />
            </div>
            <div className="space-y-2 border-t pt-6">
              <h2 className="text-sm font-medium">Or add existing prospects</h2>
              <div className="flex flex-wrap gap-2">
                <Select value={existingTag} onValueChange={setExistingTag}>
                  <SelectTrigger className="w-56"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All prospects in workspace</SelectItem>
                    {p.tags.map((t) => <SelectItem key={t.id} value={t.id}>Tagged #{t.name}</SelectItem>)}
                  </SelectContent>
                </Select>
                <Button variant="outline" disabled={pending} onClick={() => start(async () => {
                  const r = await addExistingProspects({ id: p.campaign.id, tagId: existingTag === "all" ? null : existingTag });
                  if (!r.ok) return void toast.error(r.error);
                  toast.success(`Added ${r.data.added} prospects${r.data.skipped ? ` · ${r.data.skipped} were already in the campaign` : ""}${r.data.skippedReplied ? ` · ${r.data.skippedReplied} who already replied left out` : ""}`, {
                    description: r.data.recentlyContacted ? `${r.data.recentlyContacted} were contacted by one of your accounts recently. They go to that same account if it sends for this campaign, otherwise they're skipped.` : undefined,
                  });
                  router.refresh();
                })}>Add</Button>
              </div>
            </div>
          </div>
        )}

        {step === 4 && (
          <div className="space-y-10">
            <SequenceBuilder
              steps={mainSteps}
              onChange={(s) => setStepsFor("main", s)}
              templates={p.templates}
              customFields={p.customFields}
              handoffTargets={p.handoffTargets}
              issues={issues.filter((i) => (i.track ?? "main") === "main")}
              locked={lockedTracks.main}
              lockedReach={lockedReach.main}
              sample={firstSample}
              emailSender={mailbox?.email_address ?? null}
              acceptBranch={triggers.on_accept === "branch"}
            />
            <StepSendersContext.Provider value={stepSenders}>
            <TriggersPanel
              triggers={triggers}
              onTriggersChange={setTriggers}
              stepsFor={stepsFor}
              setStepsFor={setStepsFor}
              issues={issues}
              lockedTracks={lockedTracks}
              lockedReach={lockedReach}
              hasInvite={mainSteps.some((s) => s.action === "connection_request")}
              hasMailbox={Boolean(emailAccountId)}
              templates={p.templates}
              customFields={p.customFields}
              handoffTargets={p.handoffTargets}
              sample={firstSample}
              emailSender={mailbox?.email_address ?? null}
              aiMode={p.aiMode}
            />
            </StepSendersContext.Provider>
          </div>
        )}

        {step === 5 && (
          <div className="space-y-5">
            <div className="grid gap-3 sm:grid-cols-3">
              <Summary label="Senders" value={selectedAccounts.length} />
              <Summary label="Prospects" value={totalProspects} />
              <Summary label="Estimated duration" value={workload.days === null ? "—" : `~${workload.days} working day${workload.days === 1 ? "" : "s"}`} hint={`${workload.actions.toLocaleString()} actions at configured limits`} />
            </div>
            <div className="rounded-xl border">
              <p className="border-b px-4 py-2.5 text-sm font-medium">Senders</p>
              {selectedAccounts.length === 0 ? <p className="px-4 py-3 text-sm text-muted-foreground">None selected</p> : selectedAccounts.map((a) => (
                <div key={a.id} className="flex items-center gap-3 border-b px-4 py-2.5 last:border-0">
                  <UserRoundCheck className="size-4 text-muted-foreground" />
                  <span className="flex-1 text-sm">{a.display_name ?? a.unipile_account_id}</span>
                  <AccountStatusBadge status={a.status} paused={a.is_paused} locked={a.is_locked} />
                  <span className="w-24 text-right text-xs text-muted-foreground">{assignedCounts.get(a.id) ?? 0} assigned</span>
                </div>
              ))}
            </div>
            {(hasEmailStep || mailbox) && (
              <div className="flex items-center gap-3 rounded-xl border px-4 py-2.5">
                <AtSign className="size-4 text-muted-foreground" />
                <span className="flex-1 text-sm">{mailbox ? <>Emails from <span className="font-medium">{mailbox.email_address ?? mailbox.display_name}</span></> : <span className="text-destructive">No email sender selected</span>}</span>
                {mailbox && <AccountStatusBadge status={mailbox.status} paused={mailbox.is_paused} />}
              </div>
            )}
            <div className="rounded-xl border">
              <p className="border-b px-4 py-2.5 text-sm font-medium">Sequence</p>
              <ol className="divide-y">
                {mainSteps.map((s, i) => (
                  <li key={i} className="flex gap-3 px-4 py-2.5 text-sm">
                    <span className="w-5 text-muted-foreground tabular-nums">{i + 1}.</span>
                    <span className="w-40 shrink-0 font-medium">{STEP_LABEL[s.action]}{s.ai_mode ? " (AI)" : ""}</span>
                    <span className="flex-1 truncate text-muted-foreground">{i > 0 ? `after ${Math.round(s.delay_minutes / 60)}h · ` : ""}{s.action === "email" && s.subject ? `${s.subject} · ` : ""}{s.body.replace(/\s+/g, " ").slice(0, 90) || "(no note)"}</span>
                  </li>
                ))}
              </ol>
            </div>
            {STEP_TRACKS.filter((t) => t !== "main" && isTrackActive(triggers, t) && stepsFor(t).length > 0).map((t) => (
              <div key={t} className="rounded-xl border">
                <p className="border-b px-4 py-2.5 text-sm font-medium">{TRACK_LABEL[t]}</p>
                <ol className="divide-y">
                  {stepsFor(t).map((s, i) => (
                    <li key={i} className="flex gap-3 px-4 py-2.5 text-sm">
                      <span className="w-5 text-muted-foreground tabular-nums">{i + 1}.</span>
                      <span className="w-40 shrink-0 font-medium">{STEP_LABEL[s.action]}{s.ai_mode ? " (AI)" : ""}</span>
                      <span className="flex-1 truncate text-muted-foreground">{`after ${Math.round(s.delay_minutes / 60)}h · `}{s.action === "email" && s.subject ? `${s.subject} · ` : ""}{s.body.replace(/\s+/g, " ").slice(0, 90)}</span>
                    </li>
                  ))}
                </ol>
              </div>
            ))}
            <div className="rounded-xl border px-4 py-3 text-sm">
              <p className="font-medium">Triggers</p>
              <ul className="text-muted-foreground">
                {describeTriggers(triggers).map((d) => <li key={d}>{d}</li>)}
                {REPLY_INTENTS.filter((i) => routeFor(triggers.reply_routes as ReplyRoutes, i) !== "channel").map((i) => (
                  <li key={i}>{INTENT_LABEL[i]} replies: {ROUTE_OPTIONS[i].find((o) => o.value === routeFor(triggers.reply_routes as ReplyRoutes, i))?.label.toLowerCase()}</li>
                ))}
                {p.aiMode === "off" && <li>AI reply classification is off on this deployment.</li>}
              </ul>
            </div>
            <div className="rounded-xl border px-4 py-3 text-sm">
              <p className="font-medium">Audience and schedule</p>
              <p className="text-muted-foreground">
                {details.audience ? AUDIENCE_LABEL[details.audience] : <span className="text-destructive">Audience not set</span>} · {details.working_days.map((d) => ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][d - 1]).join(", ")} · {details.window_start}–{details.window_end} ({details.timezone}) · {details.assignment_mode === "round_robin" ? "round robin" : "manual assignment"}
              </p>
            </div>
            {(warnings.length > 0 || blocking.length > 0) && (
              <div className="space-y-1.5 rounded-xl border border-warning/40 bg-warning/5 p-4">
                {blocking.map((b, i) => <p key={`b${i}`} className="flex gap-2 text-sm text-destructive"><AlertTriangle className="mt-0.5 size-4 shrink-0" />{issueLabel(b)}</p>)}
                {warnings.map((w, i) => <p key={i} className="flex gap-2 text-sm"><AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />{w}</p>)}
              </div>
            )}
            {sample === null && totalProspects > 0 && <p className="text-xs text-muted-foreground">Checking prospects for missing variables and email addresses…</p>}
          </div>
        )}
      </div>

      <div className="mt-10 flex items-center justify-between border-t pt-6">
        <Button variant="ghost" disabled={step === 1 || pending} onClick={() => go(step - 1)}>Back</Button>
        <div className="flex gap-2">
          {step < 5 ? (
            <>
              <Button variant="outline" disabled={pending} onClick={() => start(async () => { if (await save(step)) toast.success("Draft saved"); })}>Save</Button>
              <Button disabled={pending} onClick={() => go(step + 1)}>{pending ? "Saving…" : "Continue"}</Button>
            </>
          ) : (
            <>
              <Button variant="outline" asChild><Link href="/campaigns">Save as draft</Link></Button>
              {p.campaign.status !== "active" && <Button disabled={!canLaunch || pending} onClick={launch}><Rocket /> {p.campaign.status === "paused" ? "Resume campaign" : "Launch campaign"}</Button>}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function Summary({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) {
  return (
    <div className="rounded-xl border p-4">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-xl font-semibold tabular-nums">{value}</p>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}
