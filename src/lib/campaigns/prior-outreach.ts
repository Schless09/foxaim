/**
 * "Has anyone on the team already reached out to this person about this role?"
 *
 * Gathers every touch the workspace has on record for a set of prospects:
 * campaign sends (sending_logs, with the text that went out, plus each
 * enrollment's invite / reply times), approved Aimfox hand-offs, and LinkedIn
 * conversations in the Unibox with their messages (which also cover messages
 * a teammate sent by hand).
 *
 * Campaigns have no role field and a role is often pitched outside its
 * campaign, so whether a touch was about this role is decided from the text
 * of its messages (see role-match.ts). The one exception is outreach this very
 * campaign sent, which is about its role by definition. A touch with no text
 * on record (an invite without a note, a hand-off) counts as contacted, topic
 * unknown.
 *
 * `db` may be the RLS-bound user client; every query is scoped to `workspaceId`.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { matchRole, roleSignals, type RoleMatch } from "./role-match";

const IN_CHUNK = 100;

function chunks<T>(items: T[], size = IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export type OutreachTouch = {
  kind: "campaign" | "handoff" | "conversation";
  campaignId: string | null;
  campaignName: string | null;
  /** True when a message in this touch is about this role (or it came from this campaign). */
  sameRole: boolean;
  /** Why it counts as this role: the matching words and where they appear. */
  match: RoleMatch | null;
  /** Whether any message text was available to check. */
  hasText: boolean;
  accountId: string | null;
  /** Most recent time something happened in this touch. */
  at: string | null;
  /** Short label: "Invited", "Messaged", "Handed off to Aimfox", "LinkedIn chat"… */
  label: string;
  replied: boolean;
  conversationId?: string;
  preview?: string | null;
  direction?: "inbound" | "outbound" | null;
  /** The Unibox only has messages since sync until someone opens the chat. */
  historyLoaded?: boolean;
};

/**
 * this_role: a message the team sent (or got back) is about this role.
 * contacted: there's outreach on record, but nothing in it mentions this role.
 * none: nothing on record.
 */
export type OutreachVerdict = "this_role" | "contacted" | "none";

export type ProspectOutreach = {
  verdict: OutreachVerdict;
  /** Newest first. */
  touches: OutreachTouch[];
  replied: boolean;
};

const ACTION_LABEL: Record<string, string> = {
  connection_request: "Invited",
  message: "Messaged",
  manual_message: "Messaged",
  inmail: "InMail sent",
  email: "Emailed",
};
/** Actions that actually reach the person (a profile visit doesn't). */
const OUTREACH_ACTIONS = new Set(Object.keys(ACTION_LABEL));

const newest = (a: string | null, b: string | null) => (!a ? b : !b ? a : a > b ? a : b);
const byNewest = <T extends { at?: string | null; created_at?: string; sent_at?: string }>(a: T, b: T) =>
  ((a.at ?? a.created_at ?? a.sent_at ?? "") < (b.at ?? b.created_at ?? b.sent_at ?? "") ? 1 : -1);

export function verdictOf(touches: Pick<OutreachTouch, "sameRole">[]): OutreachVerdict {
  if (touches.some((t) => t.sameRole)) return "this_role";
  return touches.length ? "contacted" : "none";
}

type Enrollment = {
  campaign_id: string; prospect_id: string; status: string; current_step: number; assigned_account_id: string | null;
  invited_at: string | null; replied_at: string | null;
};
type Log = { campaign_id: string | null; prospect_id: string | null; account_id: string | null; action: string; message: string | null; created_at: string };
type Handoff = { campaign_id: string; prospect_id: string; account_id: string | null; provider?: string | null; decided_at: string | null; created_at: string };
type Conv = {
  id: string; account_id: string; prospect_id: string | null; attendee_provider_id: string; campaign_id: string | null;
  last_message_at: string | null; last_message_preview: string | null; last_message_direction: "inbound" | "outbound" | null; history_loaded_at: string | null;
};
type Msg = { conversation_id: string; direction: "inbound" | "outbound"; body: string; sent_at: string };

const CONV_COLS = "id, account_id, prospect_id, attendee_provider_id, campaign_id, last_message_at, last_message_preview, last_message_direction, history_loaded_at";

export async function findPriorOutreach(
  db: SupabaseClient,
  args: {
    workspaceId: string;
    campaign: { id: string; name: string };
    /** This campaign's step messages: sends that reuse this copy count as this role. */
    stepBodies?: (string | null | undefined)[];
    /** Prospects to check, with the LinkedIn ids they may have in the Unibox. */
    prospects: { id: string; providerIds?: (string | null | undefined)[] }[];
  },
): Promise<Map<string, ProspectOutreach>> {
  const { workspaceId, campaign } = args;
  const signals = roleSignals(campaign.name, args.stepBodies ?? []);
  const ids = [...new Set(args.prospects.map((p) => p.id))];
  const idSet = new Set(ids);
  const byProvider = new Map<string, string>();
  for (const p of args.prospects) for (const pid of p.providerIds ?? []) if (pid) byProvider.set(pid, p.id);

  const enrollments: Enrollment[] = [];
  const logs: Log[] = [];
  const handoffs: Handoff[] = [];
  const convs = new Map<string, Conv>();
  for (const part of chunks(ids)) {
    const [e, l, h, c] = await Promise.all([
      db.from("campaign_prospects").select("campaign_id, prospect_id, status, current_step, assigned_account_id, invited_at, replied_at").eq("workspace_id", workspaceId).in("prospect_id", part),
      db.from("sending_logs").select("campaign_id, prospect_id, account_id, action, message, created_at").eq("workspace_id", workspaceId).eq("outcome", "success").in("prospect_id", part),
      db.from("handoffs").select("campaign_id, prospect_id, account_id, provider, decided_at, created_at").eq("workspace_id", workspaceId).eq("status", "sent").in("prospect_id", part),
      db.from("conversations").select(CONV_COLS).eq("workspace_id", workspaceId).in("prospect_id", part),
    ]);
    for (const r of [e, l, h, c]) if (r.error) throw new Error(r.error.message);
    enrollments.push(...((e.data ?? []) as Enrollment[]));
    logs.push(...((l.data ?? []) as Log[]));
    handoffs.push(...((h.data ?? []) as Handoff[]));
    for (const x of (c.data ?? []) as Conv[]) convs.set(x.id, x);
  }
  // Conversations not linked to the prospect record (e.g. a teammate messaged them by hand).
  for (const part of chunks([...byProvider.keys()])) {
    const { data, error } = await db.from("conversations").select(CONV_COLS).eq("workspace_id", workspaceId).in("attendee_provider_id", part);
    if (error) throw new Error(error.message);
    for (const x of (data ?? []) as Conv[]) convs.set(x.id, x);
  }
  // The messages themselves: the only reliable way to tell what a chat was about.
  const messages = new Map<string, Msg[]>();
  const withMessages = [...convs.values()].filter((c) => c.last_message_at).map((c) => c.id);
  for (const part of chunks(withMessages, 50)) {
    const { data, error } = await db.from("messages").select("conversation_id, direction, body, sent_at").eq("workspace_id", workspaceId).in("conversation_id", part).limit(5000);
    if (error) throw new Error(error.message);
    for (const m of (data ?? []) as Msg[]) messages.set(m.conversation_id, [...(messages.get(m.conversation_id) ?? []), m]);
  }

  const campaignIds = new Set<string>();
  for (const x of [...enrollments, ...logs, ...handoffs, ...convs.values()]) if (x.campaign_id && x.campaign_id !== campaign.id) campaignIds.add(x.campaign_id);
  const names = new Map<string, string>([[campaign.id, campaign.name]]);
  for (const part of chunks([...campaignIds])) {
    const { data, error } = await db.from("campaigns").select("id, name").eq("workspace_id", workspaceId).in("id", part);
    if (error) throw new Error(error.message);
    for (const x of (data ?? []) as { id: string; name: string }[]) names.set(x.id, x.name);
  }
  const nameOf = (cid: string | null) => (cid ? names.get(cid) ?? "Deleted campaign" : null);
  const firstMatch = (texts: (string | null | undefined)[]) => {
    for (const t of texts) {
      const m = matchRole(t, signals);
      if (m) return m;
    }
    return null;
  };

  const touches = new Map<string, OutreachTouch[]>();
  const push = (pid: string, t: OutreachTouch) => touches.set(pid, [...(touches.get(pid) ?? []), t]);

  // Campaigns: one touch per (prospect, campaign), labelled by the last outreach sent.
  const logsBy = new Map<string, Log[]>();
  for (const l of logs) {
    if (!l.prospect_id || !OUTREACH_ACTIONS.has(l.action)) continue;
    const k = `${l.prospect_id}|${l.campaign_id ?? ""}`;
    logsBy.set(k, [...(logsBy.get(k) ?? []), l]);
  }
  const campaignTouch = (pid: string, cid: string | null, mine: Log[], e?: Enrollment): OutreachTouch => {
    mine.sort(byNewest);
    const last = mine[0];
    const match = firstMatch(mine.map((l) => l.message));
    return {
      kind: "campaign",
      campaignId: cid,
      campaignName: cid ? nameOf(cid) : "Manual message",
      sameRole: cid === campaign.id || !!match,
      match,
      hasText: mine.some((l) => l.message?.trim()),
      accountId: last?.account_id ?? e?.assigned_account_id ?? null,
      at: newest(newest(last?.created_at ?? null, e?.invited_at ?? null), e?.replied_at ?? null),
      label: e?.replied_at ? "Replied" : last ? ACTION_LABEL[last.action] : e?.invited_at ? "Invited" : "Contacted",
      replied: !!e?.replied_at,
    };
  };
  const seen = new Set<string>();
  for (const e of enrollments) {
    const k = `${e.prospect_id}|${e.campaign_id}`;
    seen.add(k);
    const mine = logsBy.get(k) ?? [];
    if (mine.length === 0 && !e.invited_at && !e.replied_at && e.current_step === 0) continue; // never contacted there
    push(e.prospect_id, campaignTouch(e.prospect_id, e.campaign_id, mine, e));
  }
  // Sends whose enrollment is gone (prospect removed, or moved to another campaign).
  for (const [k, mine] of logsBy) {
    if (seen.has(k)) continue;
    push(mine[0].prospect_id!, campaignTouch(mine[0].prospect_id!, mine[0].campaign_id, mine));
  }
  for (const h of handoffs) {
    push(h.prospect_id, {
      kind: "handoff",
      campaignId: h.campaign_id,
      campaignName: nameOf(h.campaign_id),
      // Aimfox's and Instantly's messages aren't visible here; a hand-off from this campaign is this role by definition.
      sameRole: h.campaign_id === campaign.id,
      match: null,
      hasText: false,
      accountId: h.account_id,
      at: h.decided_at ?? h.created_at,
      label: h.provider === "instantly" ? "Added to an Instantly email campaign" : "Handed off to Aimfox",
      replied: false,
    });
  }
  for (const c of convs.values()) {
    if (!c.last_message_at) continue; // a new-connection card with no messages yet
    const pid = c.prospect_id && idSet.has(c.prospect_id) ? c.prospect_id : byProvider.get(c.attendee_provider_id);
    if (!pid) continue;
    const msgs = (messages.get(c.id) ?? []).sort(byNewest);
    const match = firstMatch([...msgs.map((m) => m.body), c.last_message_preview]);
    push(pid, {
      kind: "conversation",
      campaignId: c.campaign_id,
      campaignName: nameOf(c.campaign_id),
      sameRole: c.campaign_id === campaign.id || !!match,
      match,
      hasText: msgs.length > 0 || !!c.last_message_preview,
      accountId: c.account_id,
      at: c.last_message_at,
      label: msgs.some((m) => m.direction === "inbound") || c.last_message_direction === "inbound" ? "LinkedIn chat (they replied)" : "LinkedIn chat",
      replied: msgs.some((m) => m.direction === "inbound") || c.last_message_direction === "inbound",
      conversationId: c.id,
      preview: c.last_message_preview,
      direction: c.last_message_direction,
      historyLoaded: !!c.history_loaded_at,
    });
  }

  const out = new Map<string, ProspectOutreach>();
  for (const id of ids) {
    const list = (touches.get(id) ?? []).sort(byNewest);
    out.set(id, { verdict: verdictOf(list), touches: list, replied: list.some((t) => t.replied) });
  }
  return out;
}

export function countVerdicts(m: Iterable<ProspectOutreach>): Record<OutreachVerdict, number> {
  const c: Record<OutreachVerdict, number> = { this_role: 0, contacted: 0, none: 0 };
  for (const o of m) c[o.verdict]++;
  return c;
}
