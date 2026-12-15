"use client";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, useTransition, type CSSProperties } from "react";
import { format, formatDistanceToNowStrict, isSameDay } from "date-fns";
import { INTENT_LABEL, INTENT_TONE, REPLY_INTENTS, type ReplyIntent } from "@/lib/campaigns/intents";
import { DraftCard, type DraftView } from "@/components/drafts/draft-card";
import { draftReplyNow } from "@/app/(app)/drafts/actions";
import { Archive, ArchiveRestore, ArrowLeft, AtSign, Check, CheckCheck, ExternalLink, Forward, Handshake, Inbox, Loader2, Mail, Search, Send, Sparkles, UserPlus, X } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { PersonAvatar } from "@/components/person-avatar";
import { ResizeHandle, useResizableWidth } from "@/components/resize-handle";
import { AudienceBadge, Pill, ProspectStatusBadge } from "@/components/status";
import { AUDIENCE_LABEL, CAMPAIGN_AUDIENCES, type CampaignAudience } from "@/lib/campaigns/audience";
import { createClient } from "@/lib/supabase/client";
import type { Conversation, CpStatus, Message } from "@/lib/db/types";
import { askOwnerToConnect, getAtlasStatus, getOwnerRequestStatus, loadEarlierMessages, handOffConversation, loadMoveOptions, markRead, moveConversationLead, sendReply, sendToAtlas, setConversationStatus, type AtlasStatus } from "./actions";
import { MoveToCampaignDialog } from "@/components/campaign/move-dialog";
import type { HandoffTarget } from "@/lib/handoffs/shared";
import type { OwnerStatus } from "@/lib/campaigns/owner-pick";
import { addNote, setProspectTags } from "../prospects/actions";
import { EmailThread } from "./email-thread";
import { DoverRow, ReplySettings, ReplyTools, useComposerOptions } from "./reply-tools";
import { BrainEvent, MemorySection, NextActionSection } from "./recruiter-brain";
import type { Play } from "@/lib/intel/insights";

type Account = { id: string; display_name: string | null; avatar_url: string | null; workspace_id: string; status: string };
type Props = {
  userId: string;
  workspaceId: string;
  workspaceNames: Record<string, string>;
  canReplyIn: Record<string, boolean>;
  conversations: Conversation[];
  accounts: Account[];
  campaigns: { id: string; name: string }[];
  newConnections: number;
  draftConversationIds: string[];
  filters: { f: string; account: string; campaign: string; audience: string; ws: string; q: string };
  selectedId: string | null;
  multiWorkspace: boolean;
};

const FILTERS = [
  ["all", "All"],
  ["needs_reply", "Needs reply"],
  ["unread", "Unread"],
  ["new", "New"],
  ["archived", "Archived"],
] as const;
/** Filters the dashboard cards link to; shown as a removable chip while active. */
const EXTRA_FILTERS: Record<string, string> = { sent_today: "Sent today", replied: "Replied · last 7 days" };

export function Unibox(p: Props) {
  const router = useRouter();
  const params = useSearchParams();
  const supabase = useMemo(() => createClient(), []);
  const selected = p.conversations.find((c) => c.id === p.selectedId) ?? null;
  // Highlight a clicked chat right away, before the navigation to it finishes.
  const [clicked, setClicked] = useState<{ id: string; from: string | null } | null>(null);
  const activeId = clicked && clicked.from === p.selectedId ? clicked.id : p.selectedId;
  const accountById = useMemo(() => new Map(p.accounts.map((a) => [a.id, a])), [p.accounts]);
  const hasDraft = useMemo(() => new Set(p.draftConversationIds), [p.draftConversationIds]);
  const listResize = useResizableWidth("unibox_list", { initial: 320, min: 260, max: 560 });
  const infoResize = useResizableWidth("unibox_info", { initial: 300, min: 240, max: 520 });

  const nav = (patch: Record<string, string | null>) => {
    const sp = new URLSearchParams(params.toString());
    for (const [k, v] of Object.entries(patch)) {
      if (v) sp.set(k, v);
      else sp.delete(k);
    }
    router.replace(`/unibox?${sp.toString()}`, { scroll: false });
  };

  // Name search: typed locally, applied to the URL (and so the server query) after a pause.
  const [search, setSearch] = useState(p.filters.q);
  const lastApplied = useRef(p.filters.q);
  useEffect(() => {
    // Back/forward or a cleared filter changed the URL: show what it holds.
    if (p.filters.q !== lastApplied.current) {
      lastApplied.current = p.filters.q;
      setSearch(p.filters.q);
    }
  }, [p.filters.q]);
  useEffect(() => {
    const next = search.trim();
    if (next === lastApplied.current) return;
    const t = setTimeout(() => {
      lastApplied.current = next;
      nav({ q: next || null, c: null });
    }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- nav reads the latest params; re-running on it would re-navigate
  }, [search]);

  // Realtime: refresh the list when conversations change in visible workspaces.
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const wsIds = p.filters.ws === "all" ? Object.keys(p.workspaceNames) : [p.workspaceId];
    // A unique name per subscription: removing a channel finishes asynchronously, and reusing the
    // name of one still being removed returns it already subscribed, which throws on .on().
    const channel = supabase.channel(`unibox-${p.userId}-${crypto.randomUUID()}`);
    for (const ws of wsIds) {
      channel.on("postgres_changes", { event: "*", schema: "public", table: "conversations", filter: `workspace_id=eq.${ws}` }, () => {
        if (refreshTimer.current) clearTimeout(refreshTimer.current);
        refreshTimer.current = setTimeout(() => router.refresh(), 400);
      });
    }
    channel.subscribe();
    return () => {
      supabase.removeChannel(channel);
    };
  }, [supabase, p.userId, p.workspaceId, p.workspaceNames, p.filters.ws, router]);

  return (
    <div
      className="grid h-full min-h-0 grid-cols-1 md:grid-cols-[var(--list-w)_minmax(0,1fr)] xl:grid-cols-[var(--list-w)_minmax(0,1fr)_var(--info-w)]"
      style={{ "--list-w": `${listResize.width}px`, "--info-w": `${infoResize.width}px` } as CSSProperties}
    >
      {/* ---------------- left: conversation list */}
      <aside className={cn("relative flex min-h-0 flex-col border-r", selected && "hidden md:flex")}>
        <ResizeHandle side="right" resize={listResize} label="Resize conversation list" className="hidden md:block" />
        <div className="space-y-2.5 border-b p-3">
          <div className="flex items-center justify-between">
            <h1 className="text-base font-semibold">Unibox</h1>
            {p.multiWorkspace && (
              <button className="text-xs text-muted-foreground hover:text-foreground" onClick={() => nav({ ws: p.filters.ws === "all" ? null : "all", c: null })}>
                {p.filters.ws === "all" ? "All workspaces ✓" : "This workspace"}
              </button>
            )}
          </div>
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Escape") setSearch(""); }}
              placeholder="Search by name or email"
              aria-label="Search conversations by name or email"
              className="h-8 pr-7 pl-8 text-xs"
            />
            {search && (
              <button onClick={() => setSearch("")} className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground hover:text-foreground" aria-label="Clear search">
                <X className="size-3.5" />
              </button>
            )}
          </div>
          <div className="-mx-3 flex gap-1 overflow-x-auto px-3 [scrollbar-width:none]">
            {FILTERS.map(([key, label]) => (
              <button
                key={key}
                onClick={() => nav({ f: key === "all" ? null : key, c: null })}
                className={cn(
                  "inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors",
                  p.filters.f === key ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground hover:text-foreground",
                  key === "new" && p.filters.f !== key && p.newConnections > 0 && "bg-brand/10 text-brand",
                )}
              >
                {key === "new" && <Handshake className="size-3" />}
                {label}
                {key === "new" && p.newConnections > 0 && <span className="tabular-nums">{p.newConnections}</span>}
              </button>
            ))}
            {EXTRA_FILTERS[p.filters.f] && (
              <button onClick={() => nav({ f: null, c: null })} className="inline-flex shrink-0 items-center gap-1 rounded-full whitespace-nowrap bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground" title="Clear filter">
                {EXTRA_FILTERS[p.filters.f]}<X className="size-3" />
              </button>
            )}
          </div>
          <div className="grid grid-cols-3 gap-2">
            <Select value={p.filters.audience || "all"} onValueChange={(v) => nav({ aud: v === "all" ? null : v, c: null })}>
              <SelectTrigger size="sm" className="w-full text-xs"><SelectValue>{p.filters.audience ? AUDIENCE_LABEL[p.filters.audience as CampaignAudience] : "Audience"}</SelectValue></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All audiences</SelectItem>
                {CAMPAIGN_AUDIENCES.map((a) => <SelectItem key={a} value={a}>{AUDIENCE_LABEL[a]}</SelectItem>)}
              </SelectContent>
            </Select>
            <Select value={p.filters.account || "all"} onValueChange={(v) => nav({ account: v === "all" ? null : v, c: null })}>
              <SelectTrigger size="sm" className="w-full text-xs"><SelectValue>{p.filters.account ? (accountById.get(p.filters.account)?.display_name ?? "Account") : "Account"}</SelectValue></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All accounts</SelectItem>
                {p.accounts.map((a) => <SelectItem key={a.id} value={a.id}>{a.display_name ?? "Account"}</SelectItem>)}
              </SelectContent>
            </Select>
            <Select value={p.filters.campaign || "all"} onValueChange={(v) => nav({ campaign: v === "all" ? null : v, c: null })}>
              <SelectTrigger size="sm" className="w-full text-xs"><SelectValue>{p.filters.campaign ? (p.campaigns.find((x) => x.id === p.filters.campaign)?.name ?? "Campaign") : "Campaign"}</SelectValue></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All campaigns</SelectItem>
                {p.campaigns.map((c) => <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {p.conversations.length === 0 ? (
            <div className="flex flex-col items-center px-6 py-16 text-center">
              <Inbox className="mb-2 size-6 text-muted-foreground" />
              <p className="text-sm font-medium">{p.filters.q ? `No one matches “${p.filters.q}”` : "Nothing here"}</p>
              <p className="text-xs text-muted-foreground">{p.filters.q ? (p.filters.f === "all" ? "Archived chats aren't searched. Try the Archived filter." : "Try another name, or clear the other filters.") : p.accounts.length === 0 ? "Connect a LinkedIn account to sync conversations." : "New messages and accepted connections appear here in real time."}</p>
            </div>
          ) : (
            p.conversations.map((c) => {
              const acc = c.account_id ? accountById.get(c.account_id) : undefined;
              const email = c.channel === "instantly";
              const active = c.id === activeId;
              const unread = c.unread_count > 0;
              // One status per row, most actionable first.
              const intent = c.last_reply_intent && c.last_reply_intent !== "other" ? c.last_reply_intent : null;
              const status = hasDraft.has(c.id) || c.draft_body ? (
                <Pill tone="violet" dot={false} className="gap-1 px-1.5 py-0 text-[10px]"><Sparkles className="size-2.5" />Draft ready</Pill>
              ) : c.status === "needs_reply" ? (
                <Pill tone="amber" dot={false} className="px-1.5 py-0 text-[10px]">Needs reply</Pill>
              ) : intent ? (
                <IntentPill intent={intent} />
              ) : null;
              return (
                <button
                  key={c.id}
                  onClick={() => {
                    setClicked({ id: c.id, from: p.selectedId });
                    nav({ c: c.id });
                  }}
                  aria-current={active ? "true" : undefined}
                  className={cn("flex w-full gap-3 border-b border-l-2 border-l-transparent px-3 py-3 text-left transition-colors hover:bg-muted/40", active && "border-l-brand bg-brand/10 hover:bg-brand/10")}
                >
                  <div className="relative">
                    <PersonAvatar name={c.attendee_name} src={c.attendee_avatar_url} className="size-9" />
                    {c.is_new_connection && <span className="absolute -right-0.5 -bottom-0.5 grid size-4 place-items-center rounded-full bg-brand text-brand-foreground ring-2 ring-background"><Handshake className="size-2.5" /></span>}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className={cn("truncate text-sm", unread ? "font-semibold" : "font-medium")}>{c.attendee_name ?? c.lead_email ?? (email ? "Email lead" : "LinkedIn member")}</span>
                      <span className={cn("ml-auto shrink-0 text-[11px]", unread ? "font-medium text-brand" : "text-muted-foreground")}>{formatDistanceToNowStrict(new Date(c.last_message_at ?? c.last_activity_at), { addSuffix: false })}</span>
                      {unread && <span className="size-2 shrink-0 rounded-full bg-brand" aria-label="Unread" />}
                    </div>
                    <p className={cn("mt-0.5 line-clamp-1 text-xs", unread ? "text-foreground" : "text-muted-foreground")}>
                      {c.is_new_connection && !c.last_message_at
                        ? "Accepted your invitation"
                        : <>{c.last_message_direction === "outbound" && "You: "}{c.last_message_preview ?? ""}</>}
                    </p>
                    {/* Sender: who the prospect is talking to (often a junior recruiter's account). */}
                    <div className="mt-1 flex min-w-0 items-center gap-1.5">
                      <span className="flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground">
                        {email ? <Mail className="size-3.5 shrink-0" /> : <PersonAvatar name={acc?.display_name} src={acc?.avatar_url} className="size-3.5" />}
                        <span className="truncate">{email ? (c.mailbox ?? "Email") : (acc?.display_name ?? "Account")}{p.filters.ws === "all" ? ` · ${p.workspaceNames[c.workspace_id] ?? ""}` : ""}</span>
                      </span>
                      {status && <span className="ml-auto shrink-0">{status}</span>}
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* ---------------- middle + right */}
      {selected?.channel === "instantly" ? (
        <EmailThread
          key={selected.id}
          conversation={selected}
          canReply={p.canReplyIn[selected.workspace_id] ?? false}
          onBack={() => nav({ c: null })}
          infoResize={infoResize}
          workspaceName={p.multiWorkspace ? p.workspaceNames[selected.workspace_id] : undefined}
        />
      ) : selected ? (
        <Thread
          key={selected.id}
          conversation={selected}
          account={selected.account_id ? accountById.get(selected.account_id) : undefined}
          accounts={accountById}
          canReply={p.canReplyIn[selected.workspace_id] ?? false}
          campaigns={p.campaigns}
          onBack={() => nav({ c: null })}
          infoResize={infoResize}
        />
      ) : (
        <div className="hidden items-center justify-center text-sm text-muted-foreground md:flex xl:col-span-2">Select a conversation</div>
      )}
    </div>
  );
}

type TimelineItem =
  | { kind: "message"; at: string; message: Message }
  | { kind: "event"; at: string; event: { id: string; kind: string; detail: Record<string, unknown> } };

type ContactInfo = {
  prospect: { id: string; first_name: string | null; last_name: string | null; company: string | null; job_title: string | null; email: string | null; linkedin_url_normalized: string } | null;
  enrollment: { status: CpStatus; connection_status: string; campaign: { id: string; name: string; audience: CampaignAudience | null } | null } | null;
  notes: { id: string; body: string; created_at: string }[];
  /** Teammates' LinkedIn accounts this person is a 1st-degree connection of. */
  network: { account_id: string; connected_at: string | null }[];
  tags: string[];
};

function Thread({ conversation: c, account, accounts, canReply, campaigns, onBack, infoResize }: { conversation: Conversation; account?: Account; accounts: Map<string, Account>; canReply: boolean; campaigns: { id: string; name: string }[]; onBack: () => void; infoResize: ReturnType<typeof useResizableWidth> }) {
  const supabase = useMemo(() => createClient(), []);
  const router = useRouter();
  const [items, setItems] = useState<TimelineItem[] | null>(null);
  const [info, setInfo] = useState<ContactInfo | null>(null);
  /** The "Move to campaign" dialog: the campaign they'd leave and where they can go. */
  const [move, setMove] = useState<{ from: string; targets: HandoffTarget[]; route: { id: string; name: string }[] } | null>(null);
  const [loadingMove, setLoadingMove] = useState(false);
  const openMove = async () => {
    setLoadingMove(true);
    const r = await loadMoveOptions({ conversationId: c.id });
    setLoadingMove(false);
    if (!r.ok) return void toast.error(r.error);
    if (!r.data.source) return void toast.error("This person isn't in a campaign yet. Add them to one from Prospects instead.");
    setMove({ from: r.data.source.campaignName, targets: r.data.targets, route: r.data.route });
  };
  // Starts from the shared draft (a quick reply or soft reject picked in Slack).
  const [text, setText] = useState(c.draft_body ?? "");
  // Follow the shared draft as it changes (a send or a new play clears or replaces it), unless
  // someone has typed over it: otherwise a stale draft lingers after it was sent another way.
  const seed = c.draft_body ?? "";
  const [seen, setSeen] = useState(seed);
  if (seed !== seen) {
    setSeen(seed);
    setText((t) => (t === seen ? seed : t));
  }
  const [nonce, setNonce] = useState(() => crypto.randomUUID());
  const [sending, setSending] = useState(false);
  const [draft, setDraft] = useState<DraftView | null>(null);
  const [drafting, setDrafting] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const { options, reload: reloadOptions } = useComposerOptions(c.id);
  const historyRequested = useRef(new Set<string>());
  const [, start] = useTransition();
  const bottom = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    const [{ data: messages }, { data: events }] = await Promise.all([
      supabase.from("messages").select("*").eq("conversation_id", c.id).order("sent_at").limit(500),
      supabase.from("inbox_events").select("id, kind, detail, occurred_at").eq("conversation_id", c.id).order("occurred_at"),
    ]);
    const timeline: TimelineItem[] = [
      ...((messages ?? []) as Message[]).map((m) => ({ kind: "message" as const, at: m.sent_at, message: m })),
      ...(events ?? []).map((e) => ({ kind: "event" as const, at: e.occurred_at as string, event: { id: e.id as string, kind: e.kind as string, detail: e.detail as Record<string, unknown> } })),
    ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    setItems(timeline);
  }, [supabase, c.id]);

  const loadDraft = useCallback(async () => {
    const { data } = await supabase.from("ai_drafts").select("*").eq("conversation_id", c.id).eq("source", "reply").eq("status", "pending").order("created_at", { ascending: false }).limit(1);
    const r = data?.[0];
    // A RecruiterBrain draft: show its play and why.
    const { data: plan } = r?.reply_plan_id ? await supabase.from("reply_plans").select("reason").eq("id", r.reply_plan_id).maybeSingle() : { data: null };
    setDraft(r ? { id: r.id, source: "reply", channel: "linkedin", action: r.action, subject: null, body: r.body, ai_body: r.ai_body, review_reason: r.review_reason, model: r.model, created_at: r.created_at, error: r.error, prospectName: c.attendee_name ?? "Prospect", conversationId: c.id, play: r.reply_plan_id ? ((r.play as Play | null) ?? null) : null, playReason: (plan?.reason as string | null) ?? null } : null);
  }, [supabase, c.id, c.attendee_name]);

  const loadInfo = useCallback(async () => {
    let prospect: ContactInfo["prospect"] = null;
    let enrollment: ContactInfo["enrollment"] = null;
    let tags: string[] = [];
    if (c.prospect_id) {
      const [{ data: pr }, { data: cp }, { data: tg }] = await Promise.all([
        supabase.from("prospects").select("id, first_name, last_name, company, job_title, email, linkedin_url_normalized").eq("id", c.prospect_id).maybeSingle(),
        supabase.from("campaign_prospects").select("status, connection_status, campaigns(id, name, audience)").eq("prospect_id", c.prospect_id).eq("assigned_account_id", c.account_id ?? "").order("created_at", { ascending: false }).limit(1),
        supabase.from("prospect_tags").select("tags(name)").eq("prospect_id", c.prospect_id),
      ]);
      prospect = pr as ContactInfo["prospect"];
      const e = cp?.[0];
      enrollment = e ? { status: e.status as CpStatus, connection_status: e.connection_status as string, campaign: e.campaigns as unknown as { id: string; name: string; audience: CampaignAudience | null } } : null;
      tags = (tg ?? []).map((t) => (t.tags as unknown as { name: string }).name);
    }
    let nq = supabase.from("internal_notes").select("id, body, created_at").order("created_at", { ascending: false }).limit(50);
    nq = c.prospect_id ? nq.or(`conversation_id.eq.${c.id},prospect_id.eq.${c.prospect_id}`) : nq.eq("conversation_id", c.id);
    const [{ data: notes }, { data: rels }] = await Promise.all([
      nq,
      supabase.from("linkedin_relations").select("account_id, connected_at").eq("workspace_id", c.workspace_id).eq("provider_id", c.attendee_provider_id ?? ""),
    ]);
    setInfo({ prospect, enrollment, notes: (notes ?? []) as ContactInfo["notes"], tags, network: (rels ?? []) as ContactInfo["network"] });
  }, [supabase, c.id, c.prospect_id, c.account_id, c.workspace_id, c.attendee_provider_id]);

  useEffect(() => {
    // Fetch on open + subscribe to new messages; state is set after the awaits.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
    void loadInfo();
    void loadDraft();
    if (c.unread_count > 0) void markRead({ conversationId: c.id });
    // First open: pull in the earlier LinkedIn messages (the realtime channel below shows them as they land).
    if (!c.history_loaded_at && canReply && !historyRequested.current.has(c.id)) {
      historyRequested.current.add(c.id);
      setLoadingHistory(true);
      void loadEarlierMessages({ conversationId: c.id })
        .then((r) => {
          if (!r.ok) toast.error(`Couldn't load earlier LinkedIn messages: ${r.error}`);
          return load();
        })
        .finally(() => setLoadingHistory(false));
    }
    const ch = supabase
      .channel(`thread-${c.id}-${crypto.randomUUID()}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "messages", filter: `conversation_id=eq.${c.id}` }, () => void load())
      .on("postgres_changes", { event: "*", schema: "public", table: "ai_drafts", filter: `conversation_id=eq.${c.id}` }, () => void loadDraft())
      .subscribe();
    return () => {
      supabase.removeChannel(ch);
    };
  }, [supabase, c.id, c.unread_count, c.history_loaded_at, canReply, load, loadInfo, loadDraft]);

  // Braces matter: newer Chrome returns a Promise from scrollIntoView(), and an effect that returns
  // anything but a function crashes React when the conversation closes.
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end" });
  }, [items]);

  const send = async () => {
    if (!text.trim() || sending) return;
    // Clear the composer at once; the Send button spins until the send settles.
    const sent = text;
    setSending(true);
    setText("");
    const r = await sendReply({ conversationId: c.id, text: sent, nonce }).catch((e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : "Send failed" }));
    setSending(false);
    if (!r.ok) {
      // Put the message back so nothing is lost; the same nonce keeps a retry from double-sending.
      setText(sent);
      return void toast.error(r.error);
    }
    if (r.data.outcome === "unknown") toast.warning(r.data.message);
    else if (r.data.outcome === "simulated") toast.message("Simulated (test mode): not sent to LinkedIn");
    setNonce(crypto.randomUUID());
    void load();
    router.refresh();
  };

  const accountOk = account?.status === "running";
  const fullName = c.attendee_name ?? "LinkedIn member";
  const campaignName = c.campaign_id ? campaigns.find((x) => x.id === c.campaign_id)?.name : undefined;

  return (
    <>
      <section className="flex min-h-0 flex-col">
        <header className="flex items-center gap-3 border-b px-4 py-2.5">
          <Button variant="ghost" size="icon-sm" className="md:hidden" onClick={onBack} aria-label="Back"><ArrowLeft /></Button>
          <PersonAvatar name={fullName} src={c.attendee_avatar_url} />
          <div className="min-w-0 flex-1">
            {profileHref(c.attendee_profile_url) ? (
              <a href={profileHref(c.attendee_profile_url)!} target="_blank" rel="noopener noreferrer" className="block truncate text-sm font-medium underline-offset-2 hover:text-brand hover:underline">{fullName}</a>
            ) : (
              <p className="truncate text-sm font-medium">{fullName}</p>
            )}
            <p className="truncate text-xs text-muted-foreground">via {account?.display_name ?? "LinkedIn account"}{campaignName ? ` · ${campaignName}` : ""}</p>
          </div>
          {canReply && (
            c.status === "archived" ? (
              <Button variant="ghost" size="sm" onClick={() => start(async () => { await setConversationStatus({ conversationId: c.id, status: "open" }); router.refresh(); })}><ArchiveRestore /> Unarchive</Button>
            ) : (
              <>
                {c.prospect_id && <Button variant="ghost" size="sm" disabled={loadingMove} onClick={() => void openMove()} title="Move to other campaigns">{loadingMove ? <Loader2 className="animate-spin" /> : <Forward />} Move</Button>}
                {c.status === "needs_reply" && <Button variant="ghost" size="sm" onClick={() => start(async () => { await setConversationStatus({ conversationId: c.id, status: "open" }); router.refresh(); })}><Check /> Mark done</Button>}
                <Button variant="ghost" size="icon-sm" onClick={() => start(async () => { await setConversationStatus({ conversationId: c.id, status: "archived" }); router.refresh(); })} aria-label="Archive"><Archive /></Button>
              </>
            )
          )}
        </header>
        <MoveToCampaignDialog
          open={move !== null}
          onOpenChange={(o) => !o && setMove(null)}
          targets={move?.targets ?? []}
          count={1}
          title={`Move ${fullName} to other campaigns`}
          description={`From ${move?.from ?? "their campaign"}. Each campaign you choose gets a hand-off on the Hand-offs page. Once one is approved, they leave ${move?.from ?? "it"} and the new campaign's senders take over.`}
          submitLabel="Queue for approval"
          suggested={move?.route.length ? {
            names: move.route.map((s) => s.name),
            onSend: async () => {
              const r = await handOffConversation({ conversationId: c.id });
              if (!r.ok) return r.error ?? "Something went wrong";
              toast.success(`Handed off to ${r.data.sent.join(" + ")}`);
              for (const e of r.data.errors) toast.error(e);
              return null;
            },
          } : null}
          onSubmit={async (targetIds, note) => {
            const r = await moveConversationLead({ conversationId: c.id, targetIds, note: note || undefined });
            if (!r.ok) return r.error;
            const { queued, alreadyQueued } = r.data;
            toast.success(`${queued} hand-off${queued === 1 ? "" : "s"} waiting for approval${alreadyQueued ? ` · ${alreadyQueued} already waiting` : ""}`, { action: { label: "Review", onClick: () => router.push("/handoffs") } });
            return null;
          }}
        />

        <div className="min-h-0 flex-1 space-y-1 overflow-y-auto bg-muted/20 px-4 py-6">
          {items === null || (loadingHistory && items.length === 0) ? (
            <div className="flex flex-col items-center gap-2 py-10 text-sm text-muted-foreground">
              <Loader2 className="size-5 animate-spin" />
              {loadingHistory && <p>Loading earlier LinkedIn messages…</p>}
            </div>
          ) : (
            <>
              {loadingHistory && (
                <p className="flex items-center justify-center gap-2 pb-2 text-xs text-muted-foreground"><Loader2 className="size-3 animate-spin" /> Loading earlier LinkedIn messages…</p>
              )}
              {items.length === 0 && !c.is_new_connection && <p className="py-10 text-center text-sm text-muted-foreground">No messages yet.</p>}
              {items.map((it, i) => {
                const prev = items[i - 1];
                const dayBreak = !prev || !isSameDay(new Date(prev.at), new Date(it.at));
                return (
                  <div key={it.kind === "message" ? it.message.id : it.event.id}>
                    {dayBreak && <p className="py-3 text-center text-[11px] font-medium text-muted-foreground">{format(new Date(it.at), "EEEE, MMM d")}</p>}
                    {it.kind === "event" ? (
                      it.event.kind === "new_connection" ? (
                        <div className="mx-auto my-3 flex max-w-md items-center gap-3 rounded-xl border border-brand/30 bg-brand/5 px-4 py-3">
                          <div className="grid size-8 place-items-center rounded-full bg-brand text-brand-foreground"><Handshake className="size-4" /></div>
                          <div className="text-sm">
                            <p className="font-semibold text-brand">NEW CONNECTION</p>
                            <p className="text-xs text-muted-foreground">{fullName} accepted the invitation from {String(it.event.detail.account_name ?? account?.display_name ?? "your account")} · {format(new Date(it.at), "p")}</p>
                          </div>
                        </div>
                      ) : it.event.kind === "reply_classified" ? (
                        <ClassifiedEvent detail={it.event.detail} />
                      ) : it.event.kind === "recruiter_brain" ? (
                        <BrainEvent detail={it.event.detail} />
                      ) : it.event.kind.startsWith("email_") ? (
                        <EmailEvent kind={it.event.kind} detail={it.event.detail} at={it.at} />
                      ) : null
                    ) : (
                      <MessageBubble m={it.message} />
                    )}
                  </div>
                );
              })}
              <div ref={bottom} />
            </>
          )}
        </div>

        <footer className="border-t p-3">
          {!canReply ? (
            <p className="text-center text-xs text-muted-foreground">You have read-only access to this workspace.</p>
          ) : !accountOk ? (
            <p className="text-center text-xs text-muted-foreground">{account?.display_name ?? "This account"} isn&apos;t connected. <Link href="/accounts" className="underline">Reconnect it</Link> to reply.</p>
          ) : draft ? (
            // A pending AI draft is the composer; discarding it brings the blank one back.
            <DraftCard key={`${draft.id}:${draft.ai_body}`} draft={draft} compact onDone={() => {
              // The AI draft replaced the shared one: don't let the old text reappear behind it.
              setText((t) => (t === seen ? "" : t));
              void loadDraft(); void load(); router.refresh();
            }} />
          ) : (
            <div className="rounded-xl border bg-background focus-within:ring-2 focus-within:ring-ring/30">
              <ReplyTools conversationId={c.id} options={options} showAi={false} onCompose={(d) => setText(d.body)} />
              <Textarea
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void send(); } }}
                disabled={sending}
                placeholder={`Reply as ${account?.display_name ?? "your account"}…`}
                rows={3}
                className="resize-none border-0 shadow-none focus-visible:ring-0"
              />
              <div className="flex items-center justify-between px-3 pb-2">
                <span className="text-[11px] text-muted-foreground">⌘/Ctrl + Enter to send · counts toward the account&apos;s daily message limit</span>
                <div className="flex items-center gap-1.5">
                  {c.prospect_id && !draft && (
                    <Button variant="ghost" size="sm" disabled={drafting} onClick={async () => {
                      setDrafting(true);
                      const r = await draftReplyNow({ conversationId: c.id });
                      setDrafting(false);
                      if (!r.ok) return void toast.error(r.error);
                      void loadDraft();
                    }}>{drafting ? <Loader2 className="animate-spin" /> : <Sparkles />} Draft with AI</Button>
                  )}
                  <Button size="sm" onClick={send} disabled={!text.trim() || sending}>{sending ? <><Loader2 className="animate-spin" /> Sending…</> : <><Send /> Send</>}</Button>
                </div>
              </div>
            </div>
          )}
        </footer>
      </section>

      <ContactPanel resize={infoResize} conversation={c} account={account} accounts={accounts} info={info} canEdit={canReply} settings={<><DoverRow conversationId={c.id} canEdit={canReply} /><ReplySettings options={options} canEdit={canReply} onSaved={reloadOptions} /></>} onNoteAdded={(n) => setInfo((i) => (i ? { ...i, notes: [n, ...i.notes] } : i))} />
    </>
  );
}

function MessageBubble({ m }: { m: Message }) {
  const out = m.direction === "outbound";
  return (
    <div className={cn("flex py-0.5", out ? "justify-end" : "justify-start")}>
      <div className={cn("max-w-[75%] rounded-2xl px-3.5 py-2 text-sm whitespace-pre-wrap shadow-xs", out ? "rounded-br-md bg-primary text-primary-foreground" : "rounded-bl-md border bg-card")}>
        {m.body || <span className="italic opacity-60">(attachment or unsupported content)</span>}
        <div className={cn("mt-1 flex items-center justify-end gap-1 text-[10px]", out ? "text-background/60" : "text-muted-foreground")}>
          {format(new Date(m.sent_at), "p")}
          {out && (m.status === "seen" ? <CheckCheck className="size-3" /> : m.status === "failed" ? <X className="size-3" /> : <Check className="size-3" />)}
        </div>
      </div>
    </div>
  );
}

/** Connected through this conversation's account, through other teammates, invited, or not connected. */
function ConnectionStatus({ conversation: c, info, accounts }: { conversation: Conversation; info: ContactInfo | null; accounts: Map<string, Account> }) {
  const mine = info?.network.find((r) => r.account_id === c.account_id);
  if (c.is_new_connection || info?.enrollment?.connection_status === "connected" || mine) {
    const since = c.new_connection_at
      ? ` ${formatDistanceToNowStrict(new Date(c.new_connection_at), { addSuffix: true })}`
      : mine?.connected_at
        ? ` since ${format(new Date(mine.connected_at), "MMM yyyy")}`
        : "";
    return <Pill tone="green">Connected{since}</Pill>;
  }
  if (info?.enrollment?.connection_status === "pending") return <Pill tone="violet">Invitation pending</Pill>;
  const others = (info?.network ?? []).map((r) => accounts.get(r.account_id)?.display_name).filter(Boolean) as string[];
  if (others.length) return <span className="text-right text-xs text-muted-foreground">Not on this account · connected to {others.join(", ")}</span>;
  return <span className="text-muted-foreground">—</span>;
}

function ContactPanel({ resize, conversation: c, account, accounts, info, canEdit, settings, onNoteAdded }: { resize: ReturnType<typeof useResizableWidth>; conversation: Conversation; account?: Account; accounts: Map<string, Account>; info: ContactInfo | null; canEdit: boolean; settings?: React.ReactNode; onNoteAdded: (n: { id: string; body: string; created_at: string }) => void }) {
  const [note, setNote] = useState("");
  const [tagInput, setTagInput] = useState("");
  const [tags, setTags] = useState<string[] | null>(null);
  const shownTags = tags ?? info?.tags ?? [];
  const [pending, start] = useTransition();
  const p = info?.prospect;
  const name = c.attendee_name ?? ([p?.first_name, p?.last_name].filter(Boolean).join(" ") || "LinkedIn member");
  const saveTags = (next: string[]) => {
    setTags(next);
    if (p) start(async () => { const r = await setProspectTags({ prospectId: p.id, tags: next }); if (!r.ok) toast.error(r.error); });
  };

  return (
    <aside className="relative hidden min-h-0 border-l xl:block">
      <ResizeHandle side="left" resize={resize} label="Resize contact panel" />
      <div className="h-full overflow-y-auto">
      <div className="flex flex-col items-center border-b px-5 py-6 text-center">
        <PersonAvatar name={name} src={c.attendee_avatar_url} className="size-16" />
        {profileHref(c.attendee_profile_url ?? p?.linkedin_url_normalized) ? (
          <a href={profileHref(c.attendee_profile_url ?? p?.linkedin_url_normalized)!} target="_blank" rel="noopener noreferrer" className="mt-3 font-medium underline-offset-2 hover:text-brand hover:underline">{name}</a>
        ) : (
          <p className="mt-3 font-medium">{name}</p>
        )}
        <p className="text-xs text-muted-foreground">{p?.job_title ?? c.attendee_headline ?? ""}{p?.company ? ` · ${p.company}` : ""}</p>
        {(c.attendee_profile_url || p?.linkedin_url_normalized) && (
          <a href={c.attendee_profile_url ?? p!.linkedin_url_normalized} target="_blank" rel="noreferrer" className="mt-2 inline-flex items-center gap-1 text-xs text-brand hover:underline">View LinkedIn profile <ExternalLink className="size-3" /></a>
        )}
      </div>
      <dl className="space-y-3 border-b px-5 py-4 text-sm">
        <Row label="LinkedIn sender"><span className="flex items-center gap-1.5"><PersonAvatar name={account?.display_name} src={account?.avatar_url} className="size-4" />{account?.display_name ?? "—"}</span></Row>
        <Row label="Connection">
          <ConnectionStatus conversation={c} info={info} accounts={accounts} />
        </Row>
        <Row label="Campaign">
          {info?.enrollment?.campaign ? <span className="flex flex-wrap items-center justify-end gap-1.5"><Link href={`/campaigns/${info.enrollment.campaign.id}`} className="hover:underline">{info.enrollment.campaign.name}</Link><AudienceBadge audience={info.enrollment.campaign.audience} /></span> : <span className="text-muted-foreground">Not in a campaign</span>}
        </Row>
        {info?.enrollment && <Row label="Sequence status"><ProspectStatusBadge status={info.enrollment.status} /></Row>}
        {info?.enrollment?.campaign && c.prospect_id && <OwnerRow conversationId={c.id} campaignId={info.enrollment.campaign.id} canEdit={canEdit} />}
        {c.prospect_id && <AtlasRow conversationId={c.id} canEdit={canEdit} />}
        {p?.email && <Row label="Email"><a href={`mailto:${p.email}`} className="truncate hover:underline">{p.email}</a></Row>}
      </dl>
      <NextActionSection conversationId={c.id} canEdit={canEdit} refreshKey={info} />
      {c.prospect_id && <MemorySection conversationId={c.id} canEdit={canEdit} refreshKey={info} />}
      {settings}
      {p && (
        <div className="space-y-2 border-b px-5 py-4">
          <p className="text-xs font-medium text-muted-foreground">Tags</p>
          <div className="flex flex-wrap gap-1">
            {shownTags.map((t) => (
              <Badge key={t} variant="secondary" className="gap-1 font-normal">#{t}{canEdit && <button onClick={() => saveTags(shownTags.filter((x) => x !== t))} aria-label={`Remove ${t}`}><X className="size-3" /></button>}</Badge>
            ))}
          </div>
          {canEdit && (
            <form onSubmit={(e) => { e.preventDefault(); const t = tagInput.trim().toLowerCase(); if (t && !shownTags.includes(t)) saveTags([...shownTags, t]); setTagInput(""); }}>
              <Input value={tagInput} onChange={(e) => setTagInput(e.target.value)} placeholder="Add tag…" className="h-7 text-xs" disabled={pending} />
            </form>
          )}
        </div>
      )}
      <div className="space-y-3 px-5 py-4">
        <p className="text-xs font-medium text-muted-foreground">Internal notes</p>
        {canEdit && (
          <form
            className="space-y-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!note.trim()) return;
              start(async () => {
                const r = await addNote({ conversationId: c.id, prospectId: c.prospect_id ?? undefined, body: note });
                if (!r.ok) return void toast.error(r.error);
                onNoteAdded(r.data);
                setNote("");
              });
            }}
          >
            <Textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} placeholder="Only your team sees this" className="text-sm" />
            <Button size="xs" variant="outline" disabled={!note.trim() || pending}>Add note</Button>
          </form>
        )}
        {info?.notes.map((n) => (
          <div key={n.id} className="rounded-lg bg-muted/50 px-3 py-2 text-sm">
            <p className="whitespace-pre-wrap">{n.body}</p>
            <p className="mt-1 text-[11px] text-muted-foreground">{formatDistanceToNowStrict(new Date(n.created_at), { addSuffix: true })}</p>
          </div>
        ))}
      </div>
      </div>
    </aside>
  );
}

const OWNER_JOB_LABEL: Record<string, string> = {
  scheduled: "queued",
  executing: "sending",
  succeeded: "sent",
  unknown: "being confirmed",
  failed: "failed",
  dead: "failed",
  cancelled: "cancelled",
};

/** Ask one of the campaign's relationship owners to send their own connection request. */
function OwnerRow({ conversationId, campaignId, canEdit }: { conversationId: string; campaignId: string; canEdit: boolean }) {
  // Keyed by conversation + campaign so switching conversations never shows a stale status.
  const key = `${conversationId}:${campaignId}`;
  const [loaded, setLoaded] = useState<{ key: string; data: OwnerStatus } | null>(null);
  const status = loaded?.key === key ? loaded.data : null;
  const setStatus = (data: OwnerStatus) => setLoaded({ key, data });
  const [pending, start] = useTransition();
  useEffect(() => {
    let live = true;
    void getOwnerRequestStatus({ conversationId, campaignId }).then((r) => live && r.ok && setLoaded({ key: `${conversationId}:${campaignId}`, data: r.data }));
    return () => { live = false; };
  }, [conversationId, campaignId]);
  if (!status || status.owners.length === 0) return null;
  const r = status.request;
  const names = status.owners.map((o) => o.name.split(" ")[0]).join(" or ");
  const ask = () => start(async () => {
    const res = await askOwnerToConnect({ conversationId, campaignId });
    if (!res.ok) return void toast.error(res.error);
    setStatus(res.data);
    const q = res.data.request;
    if (q.state === "requested") toast.success(`${q.owner} will send a connection request`);
    else if (q.state === "already_connected") toast.info(`${q.owner} is already connected`);
  });
  const retryable = r.state === "requested" && ["failed", "dead", "cancelled"].includes(r.jobStatus);
  return (
    <Row label="Owner">
      {r.state === "already_connected" ? (
        <Pill tone="green">Connected to {r.owner}</Pill>
      ) : r.state === "requested" && !retryable ? (
        <span title={r.error ?? undefined}><Pill tone={r.jobStatus === "succeeded" ? "violet" : "gray"}>{r.owner}&apos;s request {OWNER_JOB_LABEL[r.jobStatus] ?? r.jobStatus}</Pill></span>
      ) : canEdit ? (
        <Button size="xs" variant="outline" disabled={pending} onClick={ask} title={retryable ? r.error ?? undefined : undefined}>
          <UserPlus /> {retryable ? `Retry ${r.owner}'s request` : `Ask ${names} to connect`}
        </Button>
      ) : (
        <span className="text-muted-foreground">{retryable ? `${r.owner}'s request ${OWNER_JOB_LABEL[r.jobStatus]}` : "Not requested"}</span>
      )}
    </Row>
  );
}

/** Atlas sync state for this person, with a button to send them now. */
function AtlasRow({ conversationId, canEdit }: { conversationId: string; canEdit: boolean }) {
  const [loaded, setLoaded] = useState<{ key: string; data: AtlasStatus | null } | null>(null);
  const status = loaded?.key === conversationId ? loaded.data : null;
  const [pending, start] = useTransition();
  useEffect(() => {
    let live = true;
    void getAtlasStatus({ conversationId }).then((r) => live && r.ok && setLoaded({ key: conversationId, data: r.data }));
    return () => { live = false; };
  }, [conversationId]);
  if (!status?.connected) return null;
  const item = status.item;
  const send = (audience: CampaignAudience) => start(async () => {
    const r = await sendToAtlas({ conversationId, audience });
    if (!r.ok) return void toast.error(r.error);
    setLoaded({ key: conversationId, data: r.data });
    toast.success(`Sending to Atlas as a ${audience === "recruiting" ? "candidate" : "contact"}`);
  });
  const kind = (a: CampaignAudience | null) => (a === "business_development" ? "contact" : "candidate");
  const buttons = (label: string) =>
    !canEdit ? null : status.suggested && label !== "Retry" ? (
      <Button size="xs" variant="outline" disabled={pending} onClick={() => send(status.suggested!)}>{label} as {kind(status.suggested)}</Button>
    ) : (
      <span className="flex gap-1">
        <Button size="xs" variant="outline" disabled={pending} onClick={() => send("recruiting")}>Candidate</Button>
        <Button size="xs" variant="outline" disabled={pending} onClick={() => send("business_development")}>Contact</Button>
      </span>
    );
  return (
    <Row label="Atlas">
      {item?.status === "synced" ? (
        <span title={item.syncedAt ? `Synced ${formatDistanceToNowStrict(new Date(item.syncedAt), { addSuffix: true })}` : undefined}><Pill tone="green">In Atlas as {kind(item.audience)}</Pill></span>
      ) : item?.status === "pending" ? (
        <span title={item.error ?? undefined}><Pill tone="gray">{item.error ? "Retrying" : "Sending"}</Pill></span>
      ) : item ? (
        <span className="flex items-center gap-1.5" title={item.error ?? undefined}><Pill tone="red">Not synced</Pill>{buttons("Retry")}</span>
      ) : (
        buttons("Add")
      )}
    </Row>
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

/** Campaign email activity shown inline in the LinkedIn conversation timeline. */
function EmailEvent({ kind, detail, at }: { kind: string; detail: Record<string, unknown>; at: string }) {
  const str = (k: string) => (typeof detail[k] === "string" ? (detail[k] as string) : null);
  const title = kind === "email_sent" ? (detail.simulated ? "EMAIL SIMULATED" : "EMAIL SENT") : kind === "email_received" ? "EMAIL REPLY" : "EMAIL BOUNCED";
  const line =
    kind === "email_sent" ? `To ${str("to") ?? "prospect"}${str("from") ? ` from ${str("from")}` : ""}`
    : kind === "email_received" ? `From ${str("from") ?? "prospect"}${str("mailbox") ? ` to ${str("mailbox")}` : ""}`
    : `To ${str("to") ?? "prospect"}${str("reason") ? ` · ${str("reason")}` : ""}`;
  return (
    <div className={`mx-auto my-3 flex max-w-md items-start gap-3 rounded-xl border px-4 py-3 ${kind === "email_bounced" ? "border-destructive/30 bg-destructive/5" : "bg-muted/40"}`}>
      <div className="grid size-8 shrink-0 place-items-center rounded-full bg-background ring-1 ring-border"><AtSign className="size-4" /></div>
      <div className="min-w-0 text-sm">
        <p className="text-xs font-semibold tracking-wide">{title}</p>
        {str("subject") && <p className="truncate font-medium">{str("subject")}</p>}
        {str("snippet") && <p className="line-clamp-2 text-xs text-muted-foreground">{str("snippet")}</p>}
        <p className="text-xs text-muted-foreground">{line} · {format(new Date(at), "p")}</p>
      </div>
    </div>
  );
}

function IntentPill({ intent }: { intent: string }) {
  const known = (REPLY_INTENTS as readonly string[]).includes(intent);
  if (!known) return null;
  const i = intent as ReplyIntent;
  return <Pill tone={INTENT_TONE[i]} dot={false} className="px-1.5 py-0 text-[10px]">{INTENT_LABEL[i]}</Pill>;
}

const OUTCOME_TEXT: Record<string, string> = { branched: "follow-up steps started", stopped: "sequence stopped", snoozed: "sequence paused until they're back", recorded: "sequence continues" };

/** The AI label on a reply, shown right under the message it describes. */
function ClassifiedEvent({ detail }: { detail: Record<string, unknown> }) {
  const intent = String(detail.intent ?? "");
  if (!(REPLY_INTENTS as readonly string[]).includes(intent)) return null;
  const outcomes = Array.isArray(detail.outcomes) ? [...new Set((detail.outcomes as string[]).map((o) => OUTCOME_TEXT[o]).filter(Boolean))] : [];
  const confidence = typeof detail.confidence === "number" ? Math.round(detail.confidence * 100) : null;
  return (
    <div className="mx-auto my-2 flex max-w-md items-start gap-2 px-2 text-xs text-muted-foreground">
      <Sparkles className="mt-0.5 size-3.5 shrink-0 text-brand" />
      <p>
        <IntentPill intent={intent} />
        {confidence !== null && detail.model !== "mock" ? <span className="ml-1.5">{confidence}%</span> : null}
        {typeof detail.summary === "string" && <span className="ml-1.5">{detail.summary}</span>}
        {typeof detail.follow_up_on === "string" && <span> · Follow up on {detail.follow_up_on}</span>}
        {outcomes.length > 0 && <span> · {outcomes.join(", ")}</span>}
      </p>
    </div>
  );
}

/** A LinkedIn profile URL as a safe http(s) link, or null. */
function profileHref(url: string | null | undefined): string | null {
  if (!url) return null;
  const u = /^https?:\/\//i.test(url) ? url : `https://${url.replace(/^\/+/, "")}`;
  try {
    return ["http:", "https:"].includes(new URL(u).protocol) ? u : null;
  } catch {
    return null;
  }
}
