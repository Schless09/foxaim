"use client";
/**
 * Quick replies, soft reject and Draft with AI for any conversation, plus the
 * campaign's reply settings in the side panel. Both write the conversation's
 * working draft, which Slack shows too.
 */
import { useEffect, useState, useTransition } from "react";
import { Loader2, Sparkles, Star, Undo2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { AUDIENCE_LABEL, CAMPAIGN_AUDIENCES, type CampaignAudience } from "@/lib/campaigns/audience";
import { addToDover, composeReply, draftConversationWithAi, getComposerOptions, getDoverStatus, updateCampaignReplySettings, updateInstantlyCampaign, type ComposerOptions } from "./actions";
import type { DoverStatus } from "@/lib/inbox/dover-log";

/** Loads the composer options for a conversation (null while loading). `reload` re-fetches. */
export function useComposerOptions(conversationId: string): { options: ComposerOptions | null; reload: () => void } {
  const [loaded, setLoaded] = useState<{ key: string; data: ComposerOptions } | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    void getComposerOptions({ conversationId }).then((r) => live && r.ok && setLoaded({ key: conversationId, data: r.data }));
    return () => { live = false; };
  }, [conversationId, tick]);
  return { options: loaded?.key === conversationId ? loaded.data : null, reload: () => setTick((t) => t + 1) };
}

/** The buttons above a composer. `onCompose` receives the text to put in it. */
export function ReplyTools({ conversationId, options, showAi, onCompose }: { conversationId: string; options: ComposerOptions | null; showAi: boolean; onCompose: (d: { body: string; subject: string | null }) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  if (!options) return null;
  const run = async (key: string, fn: () => Promise<{ ok: true; data: { body: string; subject: string | null } } | { ok: false; error: string }>) => {
    setBusy(key);
    const r = await fn();
    setBusy(null);
    if (!r.ok) return void toast.error(r.error);
    onCompose(r.data);
  };
  return (
    <div className="flex flex-wrap items-center gap-1.5 px-3 pt-2">
      {options.quickReplies.slice(0, 6).map((q) => (
        <Button key={q.id} variant="outline" size="xs" disabled={!!busy} title={q.isDefault ? "This campaign's default reply" : undefined} onClick={() => run(q.id, () => composeReply({ conversationId, templateId: q.id, softReject: false }))}>
          {busy === q.id ? <Loader2 className="animate-spin" /> : q.isDefault ? <Star className="fill-current" /> : null}
          {q.name}
        </Button>
      ))}
      <Button variant="outline" size="xs" disabled={!!busy} onClick={() => run("soft", () => composeReply({ conversationId, templateId: null, softReject: true }))}>
        {busy === "soft" ? <Loader2 className="animate-spin" /> : <Undo2 />} Soft reject
      </Button>
      {showAi && (
        <Button variant="outline" size="xs" disabled={!!busy || !!options.aiBlocked} title={options.aiBlocked ?? undefined} onClick={() => run("ai", () => draftConversationWithAi({ conversationId }))}>
          {busy === "ai" ? <Loader2 className="animate-spin" /> : <Sparkles />} Draft with AI
        </Button>
      )}
    </div>
  );
}

/** Campaign reply settings, editable by managers: default quick reply, job link and (Instantly campaigns) audience and AI context. */
export function ReplySettings({ options, canEdit, onSaved }: { options: ComposerOptions | null; canEdit: boolean; onSaved: () => void }) {
  const k = options?.campaign ?? null;
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  const [form, setForm] = useState<{ audience: CampaignAudience | null; aiBrief: string; replyTemplateId: string | null; jobLink: string } | null>(null);
  if (!k) return null;
  const f = form ?? { audience: k.audience, aiBrief: k.aiBrief, replyTemplateId: k.replyTemplateId, jobLink: k.jobLink ?? "" };
  const defaultName = options?.templates.find((t) => t.id === k.replyTemplateId)?.name;
  const save = () =>
    start(async () => {
      const r =
        k.kind === "instantly"
          ? await updateInstantlyCampaign({ id: k.id, audience: f.audience, aiBrief: f.aiBrief, replyTemplateId: f.replyTemplateId, jobLink: f.jobLink.trim() || null })
          : await updateCampaignReplySettings({ id: k.id, replyTemplateId: f.replyTemplateId, jobLink: f.jobLink.trim() || null });
      if (!r.ok) return void toast.error(r.error);
      toast.success("Reply settings saved");
      setOpen(false);
      setForm(null);
      onSaved();
    });
  return (
    <div className="space-y-2 border-b px-5 py-4 text-sm">
      <div className="flex items-center justify-between">
        <p className="text-xs font-medium text-muted-foreground">Reply settings · {k.name}</p>
        {canEdit && !open && <Button variant="ghost" size="xs" onClick={() => setOpen(true)}>Edit</Button>}
      </div>
      {!open ? (
        <dl className="space-y-1 text-xs">
          {k.kind === "instantly" && <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Audience</dt><dd>{k.audience ? AUDIENCE_LABEL[k.audience] : "Not set"}</dd></div>}
          <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Default reply</dt><dd className="truncate">{defaultName ?? "None"}</dd></div>
          <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Job link</dt><dd className="truncate">{k.jobLink ?? "None"}</dd></div>
          {k.kind === "instantly" && <div className="flex justify-between gap-3"><dt className="text-muted-foreground">AI context</dt><dd>{k.aiBrief.trim() ? `${k.aiBrief.trim().length} characters` : "None"}</dd></div>}
        </dl>
      ) : (
        <div className="space-y-2">
          {k.kind === "instantly" && (
            <Select value={f.audience ?? "none"} onValueChange={(v) => setForm({ ...f, audience: v === "none" ? null : (v as CampaignAudience) })}>
              <SelectTrigger size="sm" className="w-full text-xs"><SelectValue>{f.audience ? AUDIENCE_LABEL[f.audience] : "Audience"}</SelectValue></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">Not set</SelectItem>
                {CAMPAIGN_AUDIENCES.map((a) => <SelectItem key={a} value={a}>{AUDIENCE_LABEL[a]}</SelectItem>)}
              </SelectContent>
            </Select>
          )}
          <Select value={f.replyTemplateId ?? "none"} onValueChange={(v) => setForm({ ...f, replyTemplateId: v === "none" ? null : v })}>
            <SelectTrigger size="sm" className="w-full text-xs"><SelectValue>{options?.templates.find((t) => t.id === f.replyTemplateId)?.name ?? "No default reply"}</SelectValue></SelectTrigger>
            <SelectContent>
              <SelectItem value="none">No default reply</SelectItem>
              {options?.templates.map((t) => <SelectItem key={t.id} value={t.id}>{t.name}</SelectItem>)}
            </SelectContent>
          </Select>
          <Input value={f.jobLink} onChange={(e) => setForm({ ...f, jobLink: e.target.value })} placeholder="Job link, used as {{job_link}}" className="h-7 text-xs" />
          {k.kind === "instantly" && <Textarea value={f.aiBrief} onChange={(e) => setForm({ ...f, aiBrief: e.target.value })} rows={4} placeholder="AI context: what this campaign offers, what to say, links to share" className="text-xs" />}
          <div className="flex justify-end gap-1.5">
            <Button variant="ghost" size="xs" onClick={() => { setOpen(false); setForm(null); }}>Cancel</Button>
            <Button size="xs" disabled={pending} onClick={save}>{pending && <Loader2 className="animate-spin" />} Save</Button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Dover for workspaces that connected it: the candidate link, or a button to add them (or retry). */
export function DoverRow({ conversationId, canEdit }: { conversationId: string; canEdit: boolean }) {
  const [loaded, setLoaded] = useState<{ key: string; data: DoverStatus } | null>(null);
  const [pending, start] = useTransition();
  useEffect(() => {
    let live = true;
    void getDoverStatus({ conversationId }).then((r) => live && r.ok && setLoaded({ key: conversationId, data: r.data }));
    return () => { live = false; };
  }, [conversationId]);
  const s = loaded?.key === conversationId ? loaded.data : null;
  if (!s?.connected) return null;
  const add = () =>
    start(async () => {
      const r = await addToDover({ conversationId });
      if (!r.ok) return void toast.error(r.error);
      setLoaded({ key: conversationId, data: r.data });
      if (r.data.status === "added") toast.success("Added to Dover with the conversation");
      else if (r.data.status === "found") toast.success("Found in Dover; the conversation was added as a note");
      else if (r.data.error) toast.error(r.data.error);
    });
  const inDover = s.status === "added" || s.status === "found";
  return (
    <div className="flex items-center justify-between gap-3 border-b px-5 py-3 text-sm">
      <span className="text-xs text-muted-foreground">Dover</span>
      {inDover ? (
        s.candidateUrl ? <a href={s.candidateUrl} target="_blank" rel="noreferrer" className="text-xs text-brand hover:underline">View candidate · notes logged</a> : <span className="text-xs text-emerald-600">In Dover · notes logged</span>
      ) : s.status === "pending" ? (
        <span className="text-xs text-muted-foreground">Adding…</span>
      ) : canEdit ? (
        <Button variant="outline" size="xs" disabled={pending} onClick={add} title={s.error ?? "Finds them in Dover or adds them to the job in the campaign's job link, then logs every message as a note"}>
          {pending && <Loader2 className="animate-spin" />} {s.status ? "Retry Dover" : "Add to Dover"}
        </Button>
      ) : (
        <span className="text-xs text-muted-foreground" title={s.error ?? undefined}>Not in Dover</span>
      )}
    </div>
  );
}
