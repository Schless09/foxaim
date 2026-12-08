import "server-only";
/**
 * "Draft with AI" for any conversation (LinkedIn or email), used by Slack and
 * the email composer. Writes into the conversation's working draft. Needs
 * context to answer from: the campaign's AI context, else the workspace's AI
 * knowledge. LinkedIn hot replies also keep their automatic suggestion
 * (ai_drafts); this is the on-demand path.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { draftMessage, drafterMode, type HistoryItem } from "@/lib/ai/drafter";
import { REPLY_DRAFT_GUIDANCE } from "@/lib/campaigns/drafts";
import { replySubject } from "@/lib/instantly/payload";
import { saveDraft, type ConversationContext } from "./templates";

async function knowledge(workspaceId: string): Promise<string> {
  const { data } = await createAdminClient().from("workspace_settings").select("ai_knowledge").eq("workspace_id", workspaceId).maybeSingle();
  return ((data?.ai_knowledge as string | null) ?? "").trim();
}

/** Why AI can't draft for this conversation, or null when it can. */
export async function aiBlockedReason(ctx: ConversationContext): Promise<string | null> {
  if (drafterMode() === "off") return "AI drafting isn't configured";
  if (ctx.campaign?.aiBrief?.trim()) return null;
  if (await knowledge(ctx.workspaceId)) return null;
  return ctx.campaign ? `Add AI context to "${ctx.campaign.name}" first` : "Add AI knowledge in Settings first";
}

export async function draftWithAi(ctx: ConversationContext, extra?: string | null): Promise<{ ok: true } | { ok: false; error: string }> {
  const blocked = await aiBlockedReason(ctx);
  if (blocked) return { ok: false, error: blocked };
  const admin = createAdminClient();
  const [{ data: msgs }, { data: rc }] = await Promise.all([
    admin.from("messages").select("direction, body, subject, sent_at").eq("conversation_id", ctx.id).order("sent_at", { ascending: false }).limit(20),
    admin.from("reply_classifications").select("intent, summary").eq("conversation_id", ctx.id).order("created_at", { ascending: false }).limit(1),
  ]);
  const channel = ctx.channel === "instantly" ? "email" : "linkedin";
  const history: HistoryItem[] = (msgs ?? [])
    .reverse()
    .filter((m) => (m.body as string)?.trim())
    .map((m) => ({ direction: m.direction as "inbound" | "outbound", channel, text: m.body as string, subject: (m.subject as string | null) ?? null, at: m.sent_at as string }));
  const d = await draftMessage({
    kind: "reply",
    channel,
    instructions: REPLY_DRAFT_GUIDANCE,
    extra: extra ?? null,
    sender: { name: ctx.senderName },
    prospect: { name: ctx.attendeeName, company: ctx.prospect?.company ?? null, title: ctx.prospect?.job_title ?? null },
    campaign: ctx.campaign ? { name: ctx.campaign.name, description: null, brief: ctx.campaign.aiBrief } : null,
    knowledge: await knowledge(ctx.workspaceId),
    history,
    reply: rc?.[0] ? { intent: rc[0].intent as string, summary: rc[0].summary as string | null } : null,
    today: new Date().toISOString().slice(0, 10),
  });
  if (!d) return { ok: false, error: "The AI couldn't write a draft right now. Try again in a minute." };
  // Email replies stay in the thread: always "Re: <their subject>".
  await saveDraft(ctx.id, { body: d.body, subject: ctx.channel === "instantly" ? replySubject(ctx.subject) : null, source: "ai" });
  return { ok: true };
}
