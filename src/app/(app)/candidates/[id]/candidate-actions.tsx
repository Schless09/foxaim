"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Download, Loader2, Search, Sparkles, Upload } from "lucide-react";
import { useRef } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { importMpcFromAtlas, rebuildMpcProfile, runMpcMatching, saveMpcResume, setMpcCandidateStatus } from "../actions";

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

export function AtlasImport({ candidateId, linked, hasEmail, canEdit }: { candidateId: string; linked: boolean; hasEmail: boolean; canEdit: boolean }) {
  const [lookup, setLookup] = useState("");
  const [pending, start] = useTransition();
  const router = useRouter();
  return (
    <div className="space-y-2 px-5 py-3">
      <p className="text-sm text-muted-foreground">
        {linked
          ? "Linked to their Atlas record. Import again to pick up new calls, notes or a newer resume."
          : hasEmail
            ? "Not linked yet. Import finds them in Atlas by email; if that fails, enter the email or LinkedIn URL Atlas has."
            : "Not linked yet. Enter the email or LinkedIn URL Atlas has for them."}
      </p>
      {canEdit && (
        <div className="flex flex-wrap gap-2">
          {!linked && <Input value={lookup} onChange={(e) => setLookup(e.target.value)} placeholder="Email or LinkedIn URL in Atlas (optional)" className="max-w-sm" />}
          <Button
            size="sm"
            variant="outline"
            disabled={pending || (!linked && !hasEmail && !lookup.trim())}
            onClick={() =>
              start(async () => {
                const r = await importMpcFromAtlas({ candidateId, lookup: lookup.trim() || undefined });
                if (!r.ok) return void toast.error(r.error ?? "Atlas import failed");
                toast.success(r.data.summary);
                if (r.data.error) toast.error(`Profile build failed: ${r.data.error}`);
                router.refresh();
              })
            }
          >
            {pending ? <Loader2 className="animate-spin" /> : <Download />} {pending ? "Importing…" : "Import from Atlas"}
          </Button>
        </div>
      )}
    </div>
  );
}

/** Reads Wilbur's job boards for this candidate now instead of waiting for the daily sweep. */
export function RunMatching({ candidateId }: { candidateId: string }) {
  const [pending, start] = useTransition();
  const router = useRouter();
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={pending}
      onClick={() =>
        start(async () => {
          const r = await runMpcMatching({ candidateId });
          if (!r.ok) return void toast.error(r.error ?? "Matching failed");
          toast.success(
            `Read ${r.data.jobs} job${r.data.jobs === 1 ? "" : "s"} across ${r.data.searches} search${r.data.searches === 1 ? "" : "es"}${r.data.failed ? ` (${r.data.failed} failed)` : ""}. ` +
              (r.data.judgeSkipped === "daily_cap" ? "AI review is at today's spend cap; the rest is read tomorrow." : `AI reviewed ${r.data.judged} new.`) +
              (r.data.hmSkipped === "daily_cap" ? " Hiring-manager searches are at today's cap." : r.data.hiringManagers ? ` Hiring managers for ${r.data.hiringManagers} compan${r.data.hiringManagers === 1 ? "y" : "ies"}.` : ""),
          );
          router.refresh();
        })
      }
    >
      {pending ? <Loader2 className="animate-spin" /> : <Search />} {pending ? "Reading and reviewing jobs…" : "Find matches now"}
    </Button>
  );
}
