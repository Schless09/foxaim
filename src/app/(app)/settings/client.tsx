"use client";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { formatDistanceToNowStrict } from "date-fns";
import { Octagon, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { Field } from "@/components/forms";
import { COMMON_TIMEZONES } from "@/lib/engine/window";
import { setEmergencyStop, updateAiKnowledge, updateProfile, updateWorkspaceSettings } from "./actions";

export function EmergencyStop({ active, since, canEngage, canRelease }: { active: boolean; since: string | null; canEngage: boolean; canRelease: boolean }) {
  const [pending, start] = useTransition();
  const router = useRouter();
  const toggle = (on: boolean) => start(async () => { const r = await setEmergencyStop({ on }); if (!r.ok) toast.error(r.error); else toast.success(on ? "Emergency stop engaged" : "Sending re-enabled"); router.refresh(); });
  return (
    <div className={cn("flex flex-wrap items-center gap-4 rounded-xl border p-5", active ? "border-destructive/40 bg-destructive/5" : "bg-card")}>
      <div className={cn("grid size-10 place-items-center rounded-full", active ? "bg-destructive text-white" : "bg-muted")}>{active ? <Octagon className="size-5" /> : <ShieldCheck className="size-5" />}</div>
      <div className="min-w-0 flex-1">
        <p className="font-medium">{active ? "Emergency stop is active" : "Emergency stop"}</p>
        <p className="text-sm text-muted-foreground">{active ? `All LinkedIn actions are blocked${since ? ` since ${formatDistanceToNowStrict(new Date(since), { addSuffix: true })}` : ""}. Queued campaign actions were stopped.` : "Immediately blocks every outbound LinkedIn action in this workspace: campaigns and replies."}</p>
      </div>
      {active ? (
        canRelease && <Button variant="outline" disabled={pending} onClick={() => toggle(false)}>Release stop</Button>
      ) : (
        canEngage && (
          <AlertDialog>
            <AlertDialogTrigger asChild><Button variant="destructive" disabled={pending}><Octagon /> Stop all sending</Button></AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Stop all sending?</AlertDialogTitle>
                <AlertDialogDescription>No invitations, messages or replies will be sent from any account in this workspace until an admin releases the stop.</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction className="bg-destructive text-white hover:bg-destructive/90" onClick={() => toggle(true)}>Stop sending</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        )
      )}
    </div>
  );
}

export function WorkspaceSettingsForm({ initial, canEdit, liveMode }: { initial: { test_mode: boolean; default_timezone: string; webhook_retention_days: number; default_contact_scope: "all" | "campaign_and_list"; contact_cooldown_days: number }; canEdit: boolean; liveMode: boolean }) {
  const [v, setV] = useState(initial);
  const [pending, start] = useTransition();
  const router = useRouter();
  const save = (next = v) => start(async () => { const r = await updateWorkspaceSettings(next); if (!r.ok) toast.error(r.error); else toast.success("Saved"); router.refresh(); });
  return (
    <fieldset disabled={!canEdit} className="space-y-5">
      <label className="flex items-start justify-between gap-6">
        <span>
          <span className="block text-sm font-medium">Test mode</span>
          <span className="block text-xs text-muted-foreground">
            Campaign actions and replies are simulated: nothing is sent to LinkedIn, but limits, scheduling and the inbox behave normally.
            {!liveMode && " The server also runs Unipile in mock mode, so turning this off still won't contact LinkedIn."}
          </span>
        </span>
        <Switch checked={v.test_mode} onCheckedChange={(test_mode) => { const next = { ...v, test_mode }; setV(next); save(next); }} />
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Default timezone" hint="Used for new campaigns and newly connected accounts">
          <Select value={v.default_timezone} onValueChange={(tz) => setV({ ...v, default_timezone: tz })}>
            <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>{(COMMON_TIMEZONES.includes(v.default_timezone) ? COMMON_TIMEZONES : [v.default_timezone, ...COMMON_TIMEZONES]).map((z) => <SelectItem key={z} value={z}>{z}</SelectItem>)}</SelectContent>
          </Select>
        </Field>
        <Field label="Webhook log retention (days)" hint="Processed webhook payloads are deleted after this period">
          <Input type="number" min={1} max={90} value={v.webhook_retention_days} onChange={(e) => setV({ ...v, webhook_retention_days: Number(e.target.value) })} />
        </Field>
        <Field label="New LinkedIn accounts track" hint="Campaign & list only: a newly connected account saves only people it reaches through a campaign or on its part of the network list. Change any account from its menu on Accounts.">
          <Select value={v.default_contact_scope} onValueChange={(s) => setV({ ...v, default_contact_scope: s as typeof v.default_contact_scope })}>
            <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All contacts</SelectItem>
              <SelectItem value="campaign_and_list">Campaign & list contacts only</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        <Field label="Contact cooldown (days)" hint="A campaign won't reach someone another sender account contacted within this many days. Relationship owners' requests and your own replies are exempt. 0 turns it off; 45 at most.">
          <Input type="number" min={0} max={45} value={v.contact_cooldown_days} onChange={(e) => setV({ ...v, contact_cooldown_days: Number(e.target.value) })} />
        </Field>
      </div>
      {canEdit && <Button disabled={pending} onClick={() => save()}>Save changes</Button>}
      {!canEdit && <p className="text-xs text-muted-foreground">Only admins can change workspace settings.</p>}
    </fieldset>
  );
}

export function ProfileForm({ name, email }: { name: string; email: string }) {
  const [v, setV] = useState(name);
  const [pending, start] = useTransition();
  return (
    <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); start(async () => { const r = await updateProfile({ full_name: v }); if (r.ok) toast.success("Profile updated"); else toast.error(r.error); }); }}>
      <Field label="Name" className="w-64"><Input value={v} onChange={(e) => setV(e.target.value)} /></Field>
      <Field label="Email" className="w-64"><Input value={email} disabled /></Field>
      <Button variant="outline" disabled={pending}>Save</Button>
    </form>
  );
}

export const AI_KNOWLEDGE_TEMPLATE = `About us: (what the company does, for whom, in two sentences)
Offer: (what you're proposing in outreach, e.g. a 15 minute intro call)
Booking link: (e.g. https://cal.example.com/alex)
Proof points we can mention: (customers, results you're happy to quote)
Pricing: (what to say when asked, e.g. "depends on team size, happy to walk through it on a call")
FAQs:
- Q: ...  A: ...
Tone: (e.g. friendly, direct, no buzzwords)
Never: (e.g. promise discounts, mention competitors by name)`;

export function AiKnowledgeForm({ initial, canEdit, updatedAt }: { initial: string; canEdit: boolean; updatedAt: string | null }) {
  const [value, setValue] = useState(initial);
  const [pending, start] = useTransition();
  const router = useRouter();
  const dirty = value !== initial;
  return (
    <div className="space-y-3">
      <textarea
        value={value}
        onChange={(e) => setValue(e.target.value)}
        readOnly={!canEdit}
        rows={14}
        maxLength={20000}
        placeholder={AI_KNOWLEDGE_TEMPLATE}
        aria-label="AI knowledge"
        className="w-full rounded-md border bg-background px-3 py-2 font-mono text-[13px] leading-relaxed shadow-xs outline-none placeholder:text-muted-foreground/70 focus-visible:ring-2 focus-visible:ring-ring/30"
      />
      <div className="flex flex-wrap items-center gap-3">
        {canEdit && (
          <Button disabled={!dirty || pending} onClick={() => start(async () => { const r = await updateAiKnowledge({ ai_knowledge: value }); if (!r.ok) return void toast.error(r.error); toast.success("AI knowledge saved"); router.refresh(); })}>
            {pending ? "Saving…" : "Save"}
          </Button>
        )}
        {canEdit && !value.trim() && <Button variant="outline" onClick={() => setValue(AI_KNOWLEDGE_TEMPLATE)}>Start from a template</Button>}
        <span className="text-xs text-muted-foreground">{value.length.toLocaleString()} / 20,000{updatedAt ? ` · updated ${formatDistanceToNowStrict(new Date(updatedAt), { addSuffix: true })}` : ""}{!canEdit ? " · managers can edit" : ""}</span>
      </div>
    </div>
  );
}
