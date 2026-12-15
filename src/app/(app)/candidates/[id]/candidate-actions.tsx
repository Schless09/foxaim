"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Loader2, Sparkles, Upload } from "lucide-react";
import { useRef } from "react";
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

export function ResumeEditor({ candidateId, initial, canEdit, filename }: { candidateId: string; initial: string; canEdit: boolean; filename: string | null }) {
  const [text, setText] = useState(initial);
  const [pending, start] = useTransition();
  const [uploading, setUploading] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const router = useRouter();

  const upload = async (f: File) => {
    setUploading(true);
    const body = new FormData();
    body.set("candidateId", candidateId);
    body.set("file", f);
    try {
      const res = await fetch("/api/mpc/resume", { method: "POST", body });
      const json = (await res.json().catch(() => ({}))) as { error?: string; profile?: { ok: boolean; error?: string } };
      if (!res.ok) return void toast.error(json.error ?? "Upload failed");
      if (json.profile && !json.profile.ok) toast.error(`Resume saved, but the profile build failed: ${json.profile.error}`);
      else toast.success("Resume read and profile rebuilt");
      router.refresh();
    } finally {
      setUploading(false);
      if (file.current) file.current.value = "";
    }
  };

  return (
    <div className="space-y-2 px-5 py-3">
      {canEdit && (
        <div className="flex items-center gap-2">
          <input ref={file} type="file" accept=".pdf,.docx,.txt,application/pdf" className="hidden" onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])} />
          <Button size="sm" disabled={uploading} onClick={() => file.current?.click()}>
            {uploading ? <Loader2 className="animate-spin" /> : <Upload />} {uploading ? "Reading and rebuilding…" : "Upload PDF or Word"}
          </Button>
          {filename && <span className="truncate text-xs text-muted-foreground">On file: {filename}</span>}
        </div>
      )}
      <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={8} disabled={!canEdit} placeholder="Or paste the resume text here" className="text-xs" />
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
