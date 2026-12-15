"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { format } from "date-fns";
import { Check, ExternalLink, Loader2, RefreshCw, Undo2, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { decideMpcInterview, syncMpcInterviews } from "./actions";

export type InterviewView = {
  id: string;
  title: string;
  occurredAt: string;
  durationSeconds: number | null;
  recordedBy: string | null;
  name: string;
  email: string | null;
  shareUrl: string | null;
  summary: string | null;
};

export function SyncButton() {
  const [pending, start] = useTransition();
  const router = useRouter();
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={pending}
      onClick={() =>
        start(async () => {
          const r = await syncMpcInterviews({});
          if (!r.ok) return void toast.error(r.error ?? "Sync failed");
          const parts = [r.data.saved ? `${r.data.saved} call${r.data.saved === 1 ? "" : "s"}` : null, r.data.resumes ? `${r.data.resumes} resume${r.data.resumes === 1 ? "" : "s"} (${r.data.attached} matched)` : null].filter(Boolean);
          toast.success(parts.length ? `Synced ${parts.join(", ")}` : "Nothing new");
          if (r.data.slackError) toast.error(`Slack: ${r.data.slackError}`);
          router.refresh();
        })
      }
    >
      {pending ? <Loader2 className="animate-spin" /> : <RefreshCw />} Sync
    </Button>
  );
}

function meta(i: InterviewView) {
  const minutes = i.durationSeconds ? Math.max(1, Math.round(i.durationSeconds / 60)) : null;
  return [format(new Date(i.occurredAt), "MMM d, yyyy"), minutes ? `${minutes} min` : null, i.recordedBy ? `with ${i.recordedBy}` : null].filter(Boolean).join(" · ");
}

export function InterviewQueue({ items, canDecide }: { items: InterviewView[]; canDecide: boolean }) {
  const [busy, setBusy] = useState<Record<string, "mpc" | "not_mpc">>({});
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<string | null>(null);
  const router = useRouter();

  const decide = async (id: string, decision: "mpc" | "not_mpc") => {
    setBusy((b) => ({ ...b, [id]: decision }));
    const r = await decideMpcInterview({ id, decision });
    setBusy(({ [id]: _, ...rest }) => rest);
    if (!r.ok) return void toast.error(r.error ?? "Something went wrong");
    setHidden((h) => new Set(h).add(id));
    if (decision === "mpc" && r.data.candidateId) {
      toast.success("Candidate created", {
        description: r.data.atlas ?? undefined,
        action: { label: "Open", onClick: () => router.push(`/candidates/${r.data.candidateId}`) },
      });
    }
    router.refresh();
  };

  return (
    <ul className="divide-y">
      {items.filter((i) => !hidden.has(i.id)).map((i) => (
        <li key={i.id} className="px-5 py-3.5">
          <div className="flex flex-wrap items-start gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 text-sm font-medium">
                <span className="truncate">{i.name}</span>
                {i.email && i.email !== i.name && <span className="truncate text-xs font-normal text-muted-foreground">{i.email}</span>}
              </div>
              <div className="truncate text-xs text-muted-foreground">
                {i.title} · {meta(i)}
              </div>
              {i.summary && (
                <button type="button" className="mt-1 text-xs text-primary hover:underline" onClick={() => setOpen(open === i.id ? null : i.id)}>
                  {open === i.id ? "Hide summary" : "Show summary"}
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              {i.shareUrl && (
                <Button asChild variant="ghost" size="sm">
                  <a href={i.shareUrl} target="_blank" rel="noreferrer"><ExternalLink /> Fathom</a>
                </Button>
              )}
              {canDecide && (
                <>
                  <Button size="sm" variant="outline" disabled={!!busy[i.id]} onClick={() => decide(i.id, "not_mpc")}>
                    {busy[i.id] === "not_mpc" ? <Loader2 className="animate-spin" /> : <X />} No
                  </Button>
                  <Button size="sm" disabled={!!busy[i.id]} onClick={() => decide(i.id, "mpc")}>
                    {busy[i.id] === "mpc" ? <Loader2 className="animate-spin" /> : <Check />} {busy[i.id] === "mpc" ? "Building profile…" : "Yes, MPC'able"}
                  </Button>
                </>
              )}
            </div>
          </div>
          {open === i.id && i.summary && <div className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap rounded-md bg-muted/50 p-3 text-xs">{i.summary}</div>}
        </li>
      ))}
    </ul>
  );
}

export function PassedList({ items, canDecide }: { items: InterviewView[]; canDecide: boolean }) {
  const [pending, start] = useTransition();
  const router = useRouter();
  return (
    <ul className="divide-y">
      {items.map((i) => (
        <li key={i.id} className="flex items-center gap-3 px-5 py-2.5 text-sm">
          <div className="min-w-0 flex-1 truncate">
            <span className="font-medium">{i.name}</span> <span className="text-xs text-muted-foreground">{i.title} · {meta(i)}</span>
          </div>
          {canDecide && (
            <Button
              variant="ghost"
              size="sm"
              disabled={pending}
              onClick={() =>
                start(async () => {
                  const r = await decideMpcInterview({ id: i.id, decision: "pending" });
                  if (!r.ok) return void toast.error(r.error ?? "Something went wrong");
                  router.refresh();
                })
              }
            >
              <Undo2 /> Undo
            </Button>
          )}
        </li>
      ))}
    </ul>
  );
}
