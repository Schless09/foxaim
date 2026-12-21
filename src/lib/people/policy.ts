import "server-only";
/**
 * The rules RecruiterBrain never gets a say in, checked before any AI call and
 * again before a send. See notes/recruiter-brain.md ("Rules before RecruiterBrain").
 *
 * - Suppressed everywhere: handled by do_not_contact (lib/people).
 * - Outreach rest, per sender: 3 unanswered messages from one sender (LinkedIn
 *   account) rest the person from THAT sender for 90 days after the last one;
 *   5 rest them for 180. Only unanswered outreach counts: anything they write,
 *   to anyone, resets it.
 * - A no is for everyone: when their latest classified reply, to any sender in
 *   any workspace, is not interested or unsubscribe, every sender holds off for
 *   180 days from it.
 * - A live conversation in another workspace (they wrote there in the last
 *   30 days) never blocks anyone. This workspace's senders see it, and the
 *   other workspace gets a heads-up when a campaign here contacts them.
 *
 * The counting is done in Postgres (person_outreach_rest, person_live_elsewhere).
 * If it can't be read, outreach goes ahead: the rest is a courtesy, not a safety
 * control (do-not-contact is).
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { notifyWorkspace, recordActivity } from "@/lib/audit";

export const LIVE_CONVERSATION_DAYS = 30;
const HEADS_UP_EVERY_DAYS = 14;

export type OutreachRest =
  | { resting: false; unanswered: number }
  | { resting: true; reason: "unanswered" | "declined"; unanswered: number; days: number; until: string };
export type LiveElsewhere = { workspaceId: string; workspaceName: string; accountName: string; prospectId: string; at: string };

const shortDate = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

/**
 * Whether outreach to this person rests. With a sender (LinkedIn account id), only
 * that sender's unanswered messages count; a "no" to anyone always counts.
 */
export async function outreachRest(prospectId: string, now = new Date(), accountId?: string | null): Promise<OutreachRest> {
  try {
    const { data, error } = await createAdminClient().rpc("person_outreach_rest", { p_prospect_id: prospectId, p_now: now.toISOString(), p_account_id: accountId ?? null });
    if (error) throw new Error(error.message);
    const r = data as { resting: boolean; reason?: string; unanswered: number; days?: number; until?: string } | null;
    if (!r?.resting || !r.until) return { resting: false, unanswered: r?.unanswered ?? 0 };
    return { resting: true, reason: r.reason === "declined" ? "declined" : "unanswered", unanswered: r.unanswered, days: r.days ?? 90, until: new Date(r.until).toISOString() };
  } catch (e) {
    logger.warn("policy.outreach_rest_failed", { prospect: prospectId, error: e instanceof Error ? e.message : String(e) });
    return { resting: false, unanswered: 0 };
  }
}

/** Shown on the enrollment while it rests. */
export function restNote(r: Extract<OutreachRest, { resting: true }>): string {
  if (r.reason === "declined") return `Resting until ${shortDate(r.until)}: they said no to one of our senders`;
  return `Resting until ${shortDate(r.until)}: ${r.unanswered} messages in a row from this sender went unanswered`;
}

export async function liveConversationElsewhere(prospectId: string, workspaceId: string, now = new Date()): Promise<LiveElsewhere | null> {
  try {
    const { data, error } = await createAdminClient().rpc("person_live_elsewhere", { p_prospect_id: prospectId, p_workspace_id: workspaceId, p_days: LIVE_CONVERSATION_DAYS, p_now: now.toISOString() });
    if (error) throw new Error(error.message);
    const r = data as { workspace_id: string; workspace_name: string; account_name: string; prospect_id: string; at: string } | null;
    if (!r) return null;
    return { workspaceId: r.workspace_id, workspaceName: r.workspace_name, accountName: r.account_name, prospectId: r.prospect_id, at: new Date(r.at).toISOString() };
  } catch (e) {
    logger.warn("policy.live_elsewhere_failed", { prospect: prospectId, error: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

/** For this workspace's senders (and RecruiterBrain): who is talking with them elsewhere. */
export function liveNote(l: LiveElsewhere): string {
  return `${l.accountName} is in an active conversation with this person (${l.workspaceName}, they last wrote ${shortDate(l.at)})`;
}

/**
 * A campaign here just contacted someone who is talking with another workspace:
 * tell that workspace (at most once every two weeks per person).
 */
export async function headsUpLiveConversation(args: { workspaceId: string; prospectId: string; name: string | null; campaignName?: string | null; now?: Date }): Promise<boolean> {
  const live = await liveConversationElsewhere(args.prospectId, args.workspaceId, args.now);
  if (!live) return false;
  const admin = createAdminClient();
  const since = new Date((args.now ?? new Date()).getTime() - HEADS_UP_EVERY_DAYS * 86400_000).toISOString();
  const { count } = await admin.from("activities").select("id", { count: "exact", head: true }).eq("workspace_id", live.workspaceId).eq("prospect_id", live.prospectId).eq("kind", "live_conversation_heads_up").gte("created_at", since);
  if ((count ?? 0) > 0) return false;
  const { data: ws } = await admin.from("workspaces").select("name").eq("id", args.workspaceId).maybeSingle();
  const from = (ws?.name as string | undefined) ?? "Another workspace";
  const who = args.name ?? "Someone you're talking with";
  const title = `${from} just reached out to ${who}, who you're in a conversation with${args.campaignName ? ` (${args.campaignName})` : ""}`.slice(0, 300);
  await recordActivity({ workspaceId: live.workspaceId, kind: "live_conversation_heads_up", title, prospectId: live.prospectId });
  await notifyWorkspace(live.workspaceId, { kind: "live_conversation_heads_up", title, body: "Nothing was held back: client workspaces can always reach out. This is so you're not surprised.", link: "/unibox" });
  return true;
}
