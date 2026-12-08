"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { disconnectDoverAction, loadInstantlyMailboxes, removeInstantlyRoute, routeInstantlyMailboxes, updateInboxSettings, type InstantlyMailboxes } from "./inbox-actions";

type InboxSettings = { slack_channel: string | null; reply_cc: string | null; ashby_key_env: string | null };
export type DoverConnectionView = { connectedBy: string | null; connectedAt: string; lastSuccessAt: string | null; lastError: string | null } | null;

function KeySelect({ value, options, onChange, disabled, none }: { value: string | null; options: string[]; onChange: (v: string | null) => void; disabled: boolean; none: string }) {
  return (
    <Select value={value ?? "none"} onValueChange={(v) => onChange(v === "none" ? null : v)} disabled={disabled}>
      <SelectTrigger className="w-full"><SelectValue>{value ?? none}</SelectValue></SelectTrigger>
      <SelectContent>
        <SelectItem value="none">{none}</SelectItem>
        {options.map((o) => <SelectItem key={o} value={o}>{o}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}

/** Reply alerts (Slack channel), email CC, and the ATS each reply is logged to. */
export function InboxSettingsForm({ initial, canEdit, ashbyKeys, dover }: { initial: InboxSettings; canEdit: boolean; ashbyKeys: string[]; dover: DoverConnectionView }) {
  const [v, setV] = useState(initial);
  const [pending, start] = useTransition();
  const router = useRouter();
  const save = () =>
    start(async () => {
      const r = await updateInboxSettings(v);
      if (!r.ok) return void toast.error(r.error);
      toast.success("Saved");
      router.refresh();
    });
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <div className="space-y-1.5">
        <Label>Slack channel for reply alerts</Label>
        <Input value={v.slack_channel ?? ""} onChange={(e) => setV({ ...v, slack_channel: e.target.value || null })} placeholder="unibox" disabled={!canEdit} />
        <p className="text-xs text-muted-foreground">Invite the Slack app to the channel. Empty uses the default Unibox channel.</p>
      </div>
      <div className="space-y-1.5">
        <Label>CC on email replies</Label>
        <Input value={v.reply_cc ?? ""} onChange={(e) => setV({ ...v, reply_cc: e.target.value || null })} placeholder="name@company.com" disabled={!canEdit} />
        <p className="text-xs text-muted-foreground">Copied on every reply sent through Instantly from this workspace.</p>
      </div>
      <div className="space-y-1.5">
        <Label>Log replies to Ashby</Label>
        <KeySelect value={v.ashby_key_env} options={ashbyKeys} onChange={(x) => setV({ ...v, ashby_key_env: x })} disabled={!canEdit} none="Off" />
        <p className="text-xs text-muted-foreground">Every reply and answer becomes a note on the Ashby candidate (created if missing).</p>
      </div>
      <div className="space-y-1.5">
        <Label>Log to Dover</Label>
        <DoverConnect dover={dover} canEdit={canEdit} />
        <p className="text-xs text-muted-foreground">Interested replies are found or added on the job in the campaign&apos;s job link (stage Responded), then every reply and answer is a candidate note.</p>
      </div>
      {canEdit && (
        <div className="sm:col-span-2">
          <Button onClick={save} disabled={pending}>{pending && <Loader2 className="animate-spin" />} Save</Button>
        </div>
      )}
    </div>
  );
}

function DoverConnect({ dover, canEdit }: { dover: DoverConnectionView; canEdit: boolean }) {
  const [pending, start] = useTransition();
  const router = useRouter();
  if (!dover) {
    return canEdit ? (
      <Button variant="outline" asChild><a href="/api/integrations/dover/start">Connect Dover</a></Button>
    ) : (
      <p className="text-sm text-muted-foreground">Not connected</p>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span className={dover.lastError ? "text-destructive" : "text-emerald-600"} title={dover.lastError ?? undefined}>
        {dover.lastError ? "Connected, last call failed" : "Connected"}{dover.connectedBy ? ` by ${dover.connectedBy}` : ""}
      </span>
      {canEdit && (
        <>
          <Button variant="ghost" size="sm" asChild><a href="/api/integrations/dover/start">Reconnect</a></Button>
          <Button variant="ghost" size="sm" disabled={pending} onClick={() => start(async () => { const r = await disconnectDoverAction({}); if (!r.ok) return void toast.error(r.error); router.refresh(); })}>Disconnect</Button>
        </>
      )}
    </div>
  );
}

type Route = { id: string; key_env: string; mailbox: string | null };

/** Which Instantly mailboxes land in this workspace (platform operators only). */
export function InstantlyRoutes({ routes, keyEnvs }: { routes: Route[]; keyEnvs: string[] }) {
  const [keyEnv, setKeyEnv] = useState(keyEnvs[0] ?? "");
  const [loaded, setLoaded] = useState<InstantlyMailboxes | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [catchAll, setCatchAll] = useState(false);
  const [pending, start] = useTransition();
  const router = useRouter();
  const load = () =>
    start(async () => {
      const r = await loadInstantlyMailboxes({ keyEnv });
      if (!r.ok) return void toast.error(r.error);
      setLoaded(r.data);
      setPicked(new Set());
      setCatchAll(false);
    });
  const add = () =>
    start(async () => {
      const r = await routeInstantlyMailboxes({ keyEnv, mailboxes: [...picked], catchAll });
      if (!r.ok) return void toast.error(r.error);
      toast.success("Routed");
      setLoaded(null);
      router.refresh();
    });
  return (
    <div className="space-y-4">
      {routes.length === 0 ? (
        <p className="text-sm text-muted-foreground">No Instantly mailboxes come to this workspace yet.</p>
      ) : (
        <ul className="divide-y rounded-md border text-sm">
          {routes.map((r) => (
            <li key={r.id} className="flex items-center gap-3 px-3 py-2">
              <span className="flex-1">{r.mailbox ?? "Every other mailbox"}</span>
              <span className="font-mono text-xs text-muted-foreground">{r.key_env}</span>
              <Button variant="ghost" size="icon-sm" aria-label="Remove route" disabled={pending} onClick={() => start(async () => { const x = await removeInstantlyRoute({ id: r.id }); if (!x.ok) return void toast.error(x.error); router.refresh(); })}><Trash2 /></Button>
            </li>
          ))}
        </ul>
      )}
      {keyEnvs.length === 0 ? (
        <p className="text-xs text-muted-foreground">No Instantly keys are configured (environment variables named INSTANTLY…_API_KEY).</p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Select value={keyEnv} onValueChange={(x) => { setKeyEnv(x); setLoaded(null); }}>
            <SelectTrigger className="w-72"><SelectValue>{keyEnv}</SelectValue></SelectTrigger>
            <SelectContent>{keyEnvs.map((k) => <SelectItem key={k} value={k}>{k}</SelectItem>)}</SelectContent>
          </Select>
          <Button variant="outline" onClick={load} disabled={pending || !keyEnv}>{pending && !loaded && <Loader2 className="animate-spin" />} Load mailboxes</Button>
        </div>
      )}
      {loaded && (
        <div className="space-y-2 rounded-md border p-3">
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={catchAll} disabled={!!loaded.catchAll} onChange={(e) => setCatchAll(e.target.checked)} />
            Every mailbox not routed elsewhere{loaded.catchAll ? ` (taken by ${loaded.catchAll})` : ""}
          </label>
          <div className="max-h-64 space-y-1 overflow-y-auto">
            {loaded.mailboxes.map((m) => (
              <label key={m.email} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  disabled={!!m.workspace}
                  checked={picked.has(m.email)}
                  onChange={(e) => setPicked((s) => { const n = new Set(s); if (e.target.checked) n.add(m.email); else n.delete(m.email); return n; })}
                />
                <span className="flex-1">{m.email}</span>
                {m.workspace && <span className="text-xs text-muted-foreground">{m.workspace}</span>}
              </label>
            ))}
          </div>
          <Button onClick={add} disabled={pending || (!catchAll && picked.size === 0)}>Route to this workspace</Button>
        </div>
      )}
    </div>
  );
}
