"use client";
/**
 * An email thread from Instantly in the Unibox: the messages, a composer that
 * sends through Instantly from the thread's mailbox (test mode simulates it),
 * and a side panel with the lead and the campaign's reply settings.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { format } from "date-fns";
import { Archive, ArchiveRestore, ArrowLeft, Check, ExternalLink, Loader2, Mail, RefreshCw, Send } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { PersonAvatar } from "@/components/person-avatar";
import { ResizeHandle, type useResizableWidth } from "@/components/resize-handle";
import { createClient } from "@/lib/supabase/client";
import type { Conversation, Message } from "@/lib/db/types";
import { INTENT_LABEL, type ReplyIntent } from "@/lib/campaigns/intents";
import { markRead, refreshEmailThread, sendReply, setConversationStatus } from "./actions";
import { DoverRow, ReplySettings, ReplyTools, useComposerOptions } from "./reply-tools";

const SOURCE_LABEL: Record<string, string> = { ai: "AI draft", template: "Quick reply", soft_reject: "Soft reject", manual: "Edited" };

function reSubject(s: string | null | undefined): string {
  const t = (s ?? "").trim();
  if (!t) return "";
  return /^re:/i.test(t) ? t : `Re: ${t}`;
}

export function EmailThread({ conversation: c, canReply, onBack, infoResize, workspaceName }: { conversation: Conversation; canReply: boolean; onBack: () => void; infoResize: ReturnType<typeof useResizableWidth>; workspaceName?: string }) {
  const supabase = useMemo(() => createClient(), []);
  const router = useRouter();
  const [messages, setMessages] = useState<Message[] | null>(null);
  const [nonce, setNonce] = useState(() => crypto.randomUUID());
  const [sending, setSending] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [, start] = useTransition();
  const bottom = useRef<HTMLDivElement>(null);
  const { options, reload } = useComposerOptions(c.id);

  // The composer starts from the shared draft and follows it when it changes elsewhere (Slack),
  // unless someone has typed here since.
  const seed = { body: c.draft_body ?? "", subject: c.draft_subject ?? reSubject(c.subject), at: c.draft_updated_at ?? null };
  const [compose, setCompose] = useState({ ...seed, dirty: false });
  if (!compose.dirty && compose.at !== seed.at) setCompose({ ...seed, dirty: false });

  const load = useCallback(async () => {
    const { data } = await supabase.from("messages").select("*").eq("conversation_id", c.id).order("sent_at").limit(500);
    setMessages((data ?? []) as Message[]);
  }, [supabase, c.id]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
    if (c.unread_count > 0) void markRead({ conversationId: c.id });
    const ch = supabase
      .channel(`email-${c.id}-${crypto.randomUUID()}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "messages", filter: `conversation_id=eq.${c.id}` }, () => void load())
      .subscribe();
    return () => {
      supabase.removeChannel(ch);
    };
  }, [supabase, c.id, c.unread_count, load]);

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end" });
  }, [messages]);

  const send = async () => {
    if (!compose.body.trim() || sending) return;
    setSending(true);
    const r = await sendReply({ conversationId: c.id, text: compose.body, subject: compose.subject.trim() || null, nonce });
    setSending(false);
    if (!r.ok) return void toast.error(r.error);
    if (r.data.outcome === "simulated") toast.message("Simulated (test mode): not sent through Instantly");
    else if (r.data.outcome === "unknown") toast.warning(r.data.message);
    else toast.success("Sent");
    setCompose({ body: "", subject: reSubject(c.subject), at: null, dirty: true });
    setNonce(crypto.randomUUID());
    void load();
    router.refresh();
  };

  const refresh = async () => {
    setRefreshing(true);
    const r = await refreshEmailThread({ conversationId: c.id });
    setRefreshing(false);
    if (!r.ok) return void toast.error(r.error);
    void load();
    router.refresh();
  };

  const name = c.attendee_name ?? c.lead_email ?? "Lead";
  const campaign = c.external_campaign_name ?? options?.campaign?.name ?? null;
  const intent = c.last_reply_intent && c.last_reply_intent !== "other" ? INTENT_LABEL[c.last_reply_intent as ReplyIntent] : null;
  const draftLabel = c.draft_body && !compose.dirty && c.draft_source ? SOURCE_LABEL[c.draft_source] : null;

  return (
    <>
      <section className="flex min-h-0 flex-col">
        <header className="flex items-center gap-3 border-b px-4 py-2.5">
          <Button variant="ghost" size="icon-sm" className="md:hidden" onClick={onBack} aria-label="Back"><ArrowLeft /></Button>
          <PersonAvatar name={name} src={c.attendee_avatar_url} />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium">{name}</p>
            <p className="flex items-center gap-1 truncate text-xs text-muted-foreground"><Mail className="size-3" /> {c.mailbox ?? "mailbox"}{campaign ? ` · ${campaign}` : ""}</p>
          </div>
          {canReply && <Button variant="ghost" size="icon-sm" onClick={refresh} disabled={refreshing} aria-label="Refresh thread from Instantly" title="Refresh thread from Instantly">{refreshing ? <Loader2 className="animate-spin" /> : <RefreshCw />}</Button>}
          {canReply && (
            c.status === "archived" ? (
              <Button variant="ghost" size="sm" onClick={() => start(async () => { await setConversationStatus({ conversationId: c.id, status: "open" }); router.refresh(); })}><ArchiveRestore /> Reopen</Button>
            ) : (
              <>
                {c.status === "needs_reply" && <Button variant="ghost" size="sm" onClick={() => start(async () => { await setConversationStatus({ conversationId: c.id, status: "open" }); router.refresh(); })}><Check /> Mark done</Button>}
                <Button variant="ghost" size="sm" onClick={() => start(async () => { await setConversationStatus({ conversationId: c.id, status: "archived" }); router.refresh(); })} title="No reply needed: archive it and close the Slack alert"><Archive /> Acknowledge</Button>
              </>
            )
          )}
        </header>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto bg-muted/20 px-4 py-6">
          {c.subject && <p className="text-center text-xs font-medium text-muted-foreground">{c.subject}</p>}
          {messages === null ? (
            <div className="flex justify-center py-10"><Loader2 className="size-5 animate-spin text-muted-foreground" /></div>
          ) : messages.length === 0 ? (
            <p className="py-10 text-center text-sm text-muted-foreground">No messages yet.</p>
          ) : (
            messages.map((m) => <EmailMessage key={m.id} m={m} leadName={name} leadEmail={c.lead_email ?? null} mailbox={c.mailbox ?? null} />)
          )}
          <div ref={bottom} />
        </div>

        <footer className="border-t p-3">
          {!canReply ? (
            <p className="text-center text-xs text-muted-foreground">You have read-only access to this workspace.</p>
          ) : (
            <div className="rounded-xl border bg-background focus-within:ring-2 focus-within:ring-ring/30">
              <ReplyTools conversationId={c.id} options={options} showAi onCompose={(d) => setCompose({ body: d.body, subject: d.subject ?? compose.subject, at: compose.at, dirty: true })} />
              <Input
                value={compose.subject}
                onChange={(e) => setCompose({ ...compose, subject: e.target.value, dirty: true })}
                placeholder="Subject"
                className="mt-2 h-8 border-0 border-b rounded-none px-3 text-sm shadow-none focus-visible:ring-0"
              />
              <Textarea
                value={compose.body}
                onChange={(e) => setCompose({ ...compose, body: e.target.value, dirty: true })}
                onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void send(); } }}
                placeholder={`Reply from ${c.mailbox ?? "the mailbox"}…`}
                rows={5}
                className="resize-none border-0 shadow-none focus-visible:ring-0"
              />
              <div className="flex items-center justify-between gap-2 px-3 pb-2">
                <span className="truncate text-[11px] text-muted-foreground">
                  {draftLabel ? `${draftLabel} · ` : ""}{intent ? `${intent} · ` : ""}Sent by Instantly with the mailbox signature{workspaceName ? ` · ${workspaceName}` : ""}
                </span>
                <Button size="sm" onClick={send} disabled={!compose.body.trim() || sending}>{sending ? <Loader2 className="animate-spin" /> : <Send />} Send</Button>
              </div>
            </div>
          )}
        </footer>
      </section>

      <aside className="relative hidden min-h-0 border-l xl:block">
        <ResizeHandle side="left" resize={infoResize} label="Resize contact panel" />
        <div className="h-full overflow-y-auto">
          <div className="flex flex-col items-center border-b px-5 py-6 text-center">
            <PersonAvatar name={name} src={c.attendee_avatar_url} className="size-16" />
            <p className="mt-3 font-medium">{name}</p>
            {c.attendee_headline && <p className="text-xs text-muted-foreground">{c.attendee_headline}</p>}
            {c.attendee_profile_url && (
              <a href={c.attendee_profile_url} target="_blank" rel="noreferrer" className="mt-2 inline-flex items-center gap-1 text-xs text-brand hover:underline">View profile <ExternalLink className="size-3" /></a>
            )}
          </div>
          <dl className="space-y-3 border-b px-5 py-4 text-sm">
            <Row label="Email">{c.lead_email ? <a href={`mailto:${c.lead_email}`} className="truncate hover:underline">{c.lead_email}</a> : "—"}</Row>
            <Row label="Mailbox">{c.mailbox ?? "—"}</Row>
            <Row label="Campaign">{campaign ?? <span className="text-muted-foreground">Unknown</span>}</Row>
            {intent && <Row label="Reply">{intent}</Row>}
            {c.replied_at && <Row label="Last answered">{format(new Date(c.replied_at), "MMM d, p")}</Row>}
          </dl>
          <DoverRow conversationId={c.id} canEdit={canReply} />
          <ReplySettings options={options} canEdit={canReply} onSaved={reload} />
        </div>
      </aside>
    </>
  );
}

function EmailMessage({ m, leadName, leadEmail, mailbox }: { m: Message; leadName: string; leadEmail: string | null; mailbox: string | null }) {
  const out = m.direction === "outbound";
  const from = m.sender_label ?? (out ? mailbox : leadEmail ? `${leadName} <${leadEmail}>` : leadName);
  return (
    <div className={cn("rounded-xl border px-4 py-3 text-sm shadow-xs", out ? "ml-8 bg-primary/5" : "mr-8 bg-card")}>
      <div className="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
        <span className={cn("truncate font-medium", !out && "text-foreground")}>{from ?? (out ? "You" : leadName)}</span>
        <span className="ml-auto shrink-0">{format(new Date(m.sent_at), "MMM d, p")}</span>
      </div>
      <p className="whitespace-pre-wrap">{m.body || <span className="italic opacity-60">(no text)</span>}</p>
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <dt className="shrink-0 text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate text-right">{children}</dd>
    </div>
  );
}
