"use client";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { formatDistanceToNowStrict } from "date-fns";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Field } from "@/components/forms";
import { Pill } from "@/components/status";
import { connectAtlas, disconnectAtlas, retryAtlasFailures, updateAtlasSettings } from "./atlas-actions";

export type AtlasConnectionView = {
  keyHint: string;
  atlasUserEmail: string;
  enabled: boolean;
  candidateListId: string | null;
  contactListId: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
} | null;

export type AtlasQueueView = {
  counts: { pending: number; synced: number; failed: number; skipped: number };
  problems: { id: string; name: string; status: string; error: string | null; at: string }[];
};

export function AtlasSettings({ connection, queue, isAdmin, canRetry }: { connection: AtlasConnectionView; queue: AtlasQueueView; isAdmin: boolean; canRetry: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [replacing, setReplacing] = useState(false);
  const [v, setV] = useState({
    apiKey: "",
    atlasUserEmail: connection?.atlasUserEmail ?? "",
    candidateListId: connection?.candidateListId ?? "",
    contactListId: connection?.contactListId ?? "",
    enabled: connection?.enabled ?? true,
  });
  const run = (fn: () => Promise<{ ok: boolean; error?: string }>, done: string) =>
    start(async () => {
      const r = await fn();
      if (!r.ok) return void toast.error(r.error);
      toast.success(done);
      setReplacing(false);
      setV((x) => ({ ...x, apiKey: "" }));
      router.refresh();
    });

  const showKeyForm = isAdmin && (!connection || replacing);
  return (
    <div className="space-y-5 p-5">
      <div className="flex flex-wrap items-center gap-3 text-sm">
        {connection ? (
          <>
            {connection.enabled ? <Pill tone="green">Connected</Pill> : <Pill tone="gray">Paused</Pill>}
            <span className="text-muted-foreground">Key {connection.keyHint} · as {connection.atlasUserEmail}</span>
            <span className="text-muted-foreground">Last sync {connection.lastSuccessAt ? formatDistanceToNowStrict(new Date(connection.lastSuccessAt), { addSuffix: true }) : "never"}</span>
          </>
        ) : (
          <Pill tone="gray">Not connected</Pill>
        )}
      </div>
      {connection?.lastError && <p className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{connection.lastError}</p>}

      {isAdmin && (
        <div className="space-y-4">
          {showKeyForm && (
            <Field label="Atlas API key" hint="In Atlas: Settings, Developers, API keys. Stored encrypted; nobody can read it back.">
              <Input type="password" autoComplete="off" value={v.apiKey} onChange={(e) => setV({ ...v, apiKey: e.target.value })} placeholder="Paste the key" />
            </Field>
          )}
          <Field label="Your Atlas email" hint="People and notes are added in Atlas as this user.">
            <Input type="email" value={v.atlasUserEmail} onChange={(e) => setV({ ...v, atlasUserEmail: e.target.value })} placeholder="you@agency.com" />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Candidate list ID (optional)" hint="Recruiting replies are added to this Atlas list.">
              <Input value={v.candidateListId} onChange={(e) => setV({ ...v, candidateListId: e.target.value })} placeholder="List ID" />
            </Field>
            <Field label="Contact list ID (optional)" hint="Business development replies are added to this Atlas list.">
              <Input value={v.contactListId} onChange={(e) => setV({ ...v, contactListId: e.target.value })} placeholder="List ID" />
            </Field>
          </div>
          {connection && (
            <label className="flex items-center justify-between gap-6">
              <span>
                <span className="block text-sm font-medium">Send replies to Atlas</span>
                <span className="block text-xs text-muted-foreground">Turn off to pause the sync without removing the key.</span>
              </span>
              <Switch checked={v.enabled} onCheckedChange={(enabled) => setV({ ...v, enabled })} />
            </label>
          )}
          <div className="flex flex-wrap gap-2">
            {showKeyForm ? (
              <Button disabled={pending || !v.apiKey.trim()} onClick={() => run(() => connectAtlas(v), "Atlas connected")}>{connection ? "Save new key" : "Connect Atlas"}</Button>
            ) : (
              <Button disabled={pending} onClick={() => run(() => updateAtlasSettings(v), "Saved")}>Save</Button>
            )}
            {connection && !replacing && <Button variant="outline" disabled={pending} onClick={() => setReplacing(true)}>Replace key</Button>}
            {connection && <Button variant="ghost" className="text-destructive" disabled={pending} onClick={() => run(() => disconnectAtlas({}), "Atlas disconnected")}>Disconnect</Button>}
          </div>
        </div>
      )}

      {connection && (
        <div className="space-y-2 border-t pt-4 text-sm">
          <p className="text-muted-foreground">
            {queue.counts.synced} synced · {queue.counts.pending} waiting · {queue.counts.failed} failed · {queue.counts.skipped} skipped
          </p>
          {queue.problems.length > 0 && (
            <ul className="divide-y rounded-lg border text-xs">
              {queue.problems.map((p) => (
                <li key={p.id} className="flex gap-3 px-3 py-2">
                  <span className="font-medium">{p.name}</span>
                  <span className="flex-1 truncate text-muted-foreground" title={p.error ?? undefined}>{p.error ?? ""}</span>
                  <span className="text-muted-foreground">{p.status}</span>
                </li>
              ))}
            </ul>
          )}
          {canRetry && queue.counts.failed > 0 && (
            <Button size="sm" variant="outline" disabled={pending} onClick={() => start(async () => {
              const r = await retryAtlasFailures({});
              if (!r.ok) return void toast.error(r.error);
              toast.success(`Retrying ${r.data.retried}`);
              router.refresh();
            })}>Retry failed</Button>
          )}
        </div>
      )}
    </div>
  );
}
