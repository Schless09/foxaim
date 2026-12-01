"use client";
import { ArrowDown, ArrowUp, AtSign, Clock, Eye, FileText, Mail, MessageSquare, Plus, Trash2, UserPlus } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { SpintaxEditor } from "@/components/spintax-editor";
import { Field } from "@/components/forms";
import { EMAIL_SUBJECT_MAX, STEP_LABEL, WAITS_FOR_CONNECTION, type SequenceIssue, type StepInput } from "@/lib/campaigns/sequence";
import type { StepAction, Template } from "@/lib/db/types";
import type { ProspectVariables } from "@/lib/personalization";

const ICON: Record<StepAction, React.ComponentType<{ className?: string }>> = { connection_request: UserPlus, message: MessageSquare, profile_visit: Eye, inmail: Mail, email: AtSign };
const HELP: Record<StepAction, string> = {
  connection_request: "Sends an invitation. The note is optional (max 300 characters; 200 on free LinkedIn accounts).",
  message: "Sent once the prospect is a 1st-degree connection. The delay counts from when they accept.",
  profile_visit: "Views the prospect's profile so they get a visit notification.",
  inmail: "Requires InMail credits (Premium, Sales Navigator or Recruiter). Skipped for prospects who can't receive InMail.",
  email: "Sent from your connected mailbox. After a connection request, it waits for acceptance: set the wait to 0 to email as soon as they connect. Prospects without an email address skip this step.",
};

export function SequenceBuilder({ steps, onChange, templates, customFields, issues, locked, sample, emailSender }: { steps: StepInput[]; onChange: (s: StepInput[]) => void; templates: Template[]; customFields: string[]; issues: SequenceIssue[]; locked: boolean; sample?: ProspectVariables; emailSender?: string | null }) {
  const update = (i: number, patch: Partial<StepInput>) => onChange(steps.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const move = (i: number, dir: -1 | 1) => {
    const next = [...steps];
    [next[i], next[i + dir]] = [next[i + dir], next[i]];
    onChange(next);
  };
  const hasInvite = steps.some((s) => s.action === "connection_request");
  // An email right after the invitation defaults to "as soon as they accept".
  const defaultDelay = (action: StepAction) => (!steps.length ? 0 : action === "email" && steps[steps.length - 1].action === "connection_request" ? 0 : 60 * 24 * 2);
  const add = (action: StepAction) => onChange([...steps, { action, delay_minutes: defaultDelay(action), body: "", subject: null, template_id: null }]);

  return (
    <div className="space-y-0">
      {locked && <p className="mb-4 rounded-lg border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">Prospects are already moving through this sequence: you can edit messages and delays, but not add, remove or reorder steps.</p>}
      {steps.map((s, i) => {
        const Icon = ICON[s.action];
        const stepIssues = issues.filter((x) => x.step === i + 1);
        const days = Math.floor(s.delay_minutes / 1440);
        const hours = Math.floor((s.delay_minutes % 1440) / 60);
        return (
          <div key={s.id ?? `new-${i}`} className="relative pl-10">
            <div className="absolute top-0 bottom-0 left-[15px] w-px bg-border" />
            {i > 0 && (
              <div className="relative flex items-center gap-2 py-3 text-xs text-muted-foreground">
                <Clock className="absolute -left-[33px] size-4 rounded-full bg-background p-0.5" />
                Wait
                <Input type="number" min={0} max={365} value={days} onChange={(e) => update(i, { delay_minutes: Math.max(0, Number(e.target.value)) * 1440 + hours * 60 })} className="h-7 w-16" aria-label="Days" /> days
                <Input type="number" min={0} max={23} value={hours} onChange={(e) => update(i, { delay_minutes: days * 1440 + Math.min(23, Math.max(0, Number(e.target.value))) * 60 })} className="h-7 w-16" aria-label="Hours" /> hours
                {WAITS_FOR_CONNECTION.includes(s.action) && hasInvite && <span>{s.delay_minutes === 0 && s.action === "email" ? "· sent as soon as the connection is accepted" : "after the connection is accepted"}</span>}
              </div>
            )}
            <div className={cn("relative rounded-xl border bg-card", stepIssues.some((x) => x.level === "error") && "border-destructive/50")}>
              <div className="absolute top-3.5 -left-10 grid size-8 place-items-center rounded-full border bg-background text-xs font-semibold">{i + 1}</div>
              <div className="flex items-center gap-2 border-b px-4 py-2.5">
                <Icon className="size-4 text-brand" />
                <span className="text-sm font-medium">{STEP_LABEL[s.action]}</span>
                <div className="ml-auto flex items-center gap-0.5">
                  {s.action !== "profile_visit" && templates.length > 0 && (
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
                  {!locked && (
                    <>
                      <Button variant="ghost" size="icon-xs" disabled={i === 0} onClick={() => move(i, -1)} aria-label="Move up"><ArrowUp /></Button>
                      <Button variant="ghost" size="icon-xs" disabled={i === steps.length - 1} onClick={() => move(i, 1)} aria-label="Move down"><ArrowDown /></Button>
                      <Button variant="ghost" size="icon-xs" className="hover:text-destructive" onClick={() => onChange(steps.filter((_, j) => j !== i))} aria-label="Remove step"><Trash2 /></Button>
                    </>
                  )}
                </div>
              </div>
              <div className="space-y-3 p-4">
                <p className="text-xs text-muted-foreground">{HELP[s.action]}</p>
                {s.action === "email" && <p className="text-xs">From: <span className="font-medium">{emailSender ?? "choose a mailbox in the Senders step"}</span> · To: the prospect&apos;s email address</p>}
                {(s.action === "inmail" || s.action === "email") && (
                  <Field label="Subject" hint={s.action === "email" ? "Supports {{variables}} and spintax." : undefined}>
                    <Input value={s.subject ?? ""} maxLength={s.action === "email" ? EMAIL_SUBJECT_MAX : undefined} onChange={(e) => update(i, { subject: e.target.value })} placeholder={s.action === "email" ? "Great to connect, {{first_name}}" : undefined} />
                  </Field>
                )}
                {s.action !== "profile_visit" && (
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
                {stepIssues.map((x, k) => <p key={k} className={cn("text-xs", x.level === "error" ? "text-destructive" : "text-warning")}>{x.message}</p>)}
              </div>
            </div>
          </div>
        );
      })}
      {!locked && (
        <div className="relative pt-4 pl-10">
          <DropdownMenu>
            <DropdownMenuTrigger asChild><Button variant="outline"><Plus /> Add step</Button></DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuLabel className="text-xs text-muted-foreground">Actions</DropdownMenuLabel>
              {(Object.keys(STEP_LABEL) as StepAction[]).map((a) => {
                const I = ICON[a];
                return <DropdownMenuItem key={a} disabled={a === "connection_request" && hasInvite} onSelect={() => add(a)}><I className="size-4" /> {STEP_LABEL[a]}</DropdownMenuItem>;
              })}
              <DropdownMenuSeparator />
              <p className="max-w-56 px-2 py-1 text-[11px] text-muted-foreground">Profile visits and InMail run only when Unipile reports the account supports them. Email steps need a connected mailbox.</p>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
    </div>
  );
}
