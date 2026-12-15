"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { format } from "date-fns";
import { ExternalLink, Loader2, Paperclip, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { attachMpcInboxResume, dismissMpcInboxResume, setMpcResumeChannels } from "./actions";

export type InboxResume = { id: string; filename: string; postedAt: string; messageText: string | null; permalink: string | null; preview: string };

export function ResumeInbox({ items, candidates, canEdit }: { items: InboxResume[]; candidates: { id: string; name: string }[]; canEdit: boolean }) {
  const [pick, setPick] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const router = useRouter();
  const run = async (id: string, fn: () => Promise<{ ok: boolean; error?: string }>, done: string) => {
    setBusy(id);
    const r = await fn();
    setBusy(null);
    if (!r.ok) return void toast.error(r.error ?? "Something went wrong");
    toast.success(done);
    router.refresh();
  };
  return (
    <ul className="divide-y">
      {items.map((i) => (
        <li key={i.id} className="flex flex-wrap items-center gap-3 px-5 py-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-sm font-medium"><Paperclip className="size-3.5 shrink-0" /><span className="truncate">{i.filename}</span></div>
            <div className="truncate text-xs text-muted-foreground" title={i.preview}>
              {format(new Date(i.postedAt), "MMM d")}{i.messageText ? ` · ${i.messageText}` : ""} · {i.preview}
            </div>
          </div>
          {i.permalink && (
            <Button asChild variant="ghost" size="sm"><a href={i.permalink} target="_blank" rel="noreferrer"><ExternalLink /> Slack</a></Button>
          )}
          {canEdit && (
            <>
              <Select value={pick[i.id] ?? ""} onValueChange={(v) => setPick((p) => ({ ...p, [i.id]: v }))}>
                <SelectTrigger size="sm" className="w-48"><SelectValue placeholder="Whose resume?" /></SelectTrigger>
                <SelectContent>
                  {candidates.map((c) => <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}
                </SelectContent>
              </Select>
              <Button size="sm" disabled={!pick[i.id] || busy === i.id} onClick={() => run(i.id, () => attachMpcInboxResume({ inboxId: i.id, candidateId: pick[i.id] }), "Resume attached, profile rebuilt")}>
                {busy === i.id && <Loader2 className="animate-spin" />} Attach
              </Button>
              <Button size="icon-sm" variant="ghost" aria-label="Not a resume" disabled={busy === i.id} onClick={() => run(i.id, () => dismissMpcInboxResume({ inboxId: i.id }), "Dismissed")}>
                <X />
              </Button>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

export function ResumeChannels({ initial, error, canEdit }: { initial: string; error: string | null; canEdit: boolean }) {
  const [value, setValue] = useState(initial);
  const [pending, start] = useTransition();
  const router = useRouter();
  return (
    <div className="space-y-2 px-5 py-3">
      <div className="flex gap-2">
        <Input value={value} onChange={(e) => setValue(e.target.value)} disabled={!canEdit} placeholder="#resumes, #candidates" className="max-w-md" />
        {canEdit && (
          <Button
            size="sm"
            variant="outline"
            disabled={pending || value === initial}
            onClick={() =>
              start(async () => {
                const r = await setMpcResumeChannels({ channels: value });
                if (!r.ok) return void toast.error(r.error ?? "Something went wrong");
                toast.success(r.data.channels ? `Reading resumes from ${r.data.channels} channel${r.data.channels === 1 ? "" : "s"}` : "Slack resumes off");
                router.refresh();
              })
            }
          >
            {pending && <Loader2 className="animate-spin" />} Save
          </Button>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        PDF and Word files posted here are read every hour. One clear match (their email, or their full name in the file or message) is attached automatically; the rest wait below.
      </p>
      {error && <p className="text-xs text-destructive">Last Slack read: {error}</p>}
    </div>
  );
}
