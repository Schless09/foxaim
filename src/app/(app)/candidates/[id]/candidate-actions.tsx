"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { rebuildMpcProfile, saveMpcResume, setMpcCandidateStatus } from "../actions";

const STATUSES = [
  ["active", "Active"],
  ["off_market", "Off market"],
  ["placed", "Placed"],
  ["withdrawn", "Withdrawn"],
  ["archived", "Archived"],
] as const;

export function CandidateActions({ candidateId, status }: { candidateId: string; status: string }) {
  const [building, startBuild] = useTransition();
  const [saving, startSave] = useTransition();
  const router = useRouter();
  return (
    <>
      <Select
        value={status}
        disabled={saving}
        onValueChange={(v) =>
          startSave(async () => {
            const r = await setMpcCandidateStatus({ candidateId, status: v });
            if (!r.ok) return void toast.error(r.error ?? "Something went wrong");
            router.refresh();
          })
        }
      >
        <SelectTrigger size="sm" className="w-36"><SelectValue /></SelectTrigger>
        <SelectContent>
          {STATUSES.map(([v, l]) => <SelectItem key={v} value={v}>{l}</SelectItem>)}
        </SelectContent>
      </Select>
      <Button
        size="sm"
        disabled={building}
        onClick={() =>
          startBuild(async () => {
            const r = await rebuildMpcProfile({ candidateId });
            if (!r.ok) return void toast.error(r.error ?? "Profile build failed");
            toast.success(r.data.flags ? `Profile rebuilt, ${r.data.flags} thing${r.data.flags === 1 ? "" : "s"} to confirm` : "Profile rebuilt");
            router.refresh();
          })
        }
      >
        {building ? <Loader2 className="animate-spin" /> : <Sparkles />} {building ? "Building…" : "Rebuild profile"}
      </Button>
    </>
  );
}

export function ResumeEditor({ candidateId, initial, canEdit }: { candidateId: string; initial: string; canEdit: boolean }) {
  const [text, setText] = useState(initial);
  const [pending, start] = useTransition();
  const router = useRouter();
  return (
    <div className="space-y-2 px-5 py-3">
      <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={8} disabled={!canEdit} placeholder="Paste the resume here" className="text-xs" />
      {canEdit && (
        <Button
          size="sm"
          variant="outline"
          disabled={pending || text === initial}
          onClick={() =>
            start(async () => {
              const r = await saveMpcResume({ candidateId, text });
              if (!r.ok) return void toast.error(r.error ?? "Something went wrong");
              toast.success("Resume saved. Rebuild the profile to use it.");
              router.refresh();
            })
          }
        >
          {pending && <Loader2 className="animate-spin" />} Save resume
        </Button>
      )}
    </div>
  );
}
