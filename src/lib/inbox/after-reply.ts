import "server-only";
/**
 * What happens after a new reply lands in any conversation (LinkedIn or
 * email), once it's stored and classified: the Slack alert, the Ashby log and,
 * for an interested reply, the Dover add.
 * Never throws: an outage here must not lose the reply.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { QUIET_INTENTS, postReplyAlert } from "./slack-alert";
import { logReplyToAshby } from "./ashby-log";
import { saveDraft } from "./templates";
import { addConversationToDover } from "./dover-sync";
import type { ReplyIntent } from "@/lib/campaigns/intents";

export async function afterInboundReply(r: { conversationId: string; intent?: string | null; messageId: string; text: string; at: string }): Promise<void> {
  const admin = createAdminClient();
  try {
    const { data: c } = await admin.from("conversations").select("last_reply_intent, draft_body").eq("id", r.conversationId).maybeSingle();
    const intent = (r.intent ?? (c?.last_reply_intent as string | null)) as ReplyIntent | null;
    // A LinkedIn hot reply may already have an automatic AI suggestion: show it in Slack too.
    if (c && !c.draft_body) {
      const { data: ai } = await admin.from("ai_drafts").select("body").eq("conversation_id", r.conversationId).eq("source", "reply").eq("status", "pending").order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (ai?.body) await saveDraft(r.conversationId, { body: ai.body as string, subject: null, source: "ai" });
    }
    if (!intent || !QUIET_INTENTS.includes(intent)) await postReplyAlert(r.conversationId);
  } catch (e) {
    logger.warn("inbox.after_reply_slack_failed", { conversationId: r.conversationId, error: (e as Error).message });
  }
  let intent: string | null = r.intent ?? null;
  if (!intent) {
    const { data } = await admin.from("conversations").select("last_reply_intent").eq("id", r.conversationId).maybeSingle();
    intent = (data?.last_reply_intent as string | null) ?? null;
  }
  if (intent === "interested") {
    await addConversationToDover(r.conversationId, "interested").catch((e) => logger.warn("inbox.after_reply_dover_failed", { conversationId: r.conversationId, error: (e as Error).message }));
  }
  await logReplyToAshby({ conversationId: r.conversationId, direction: "inbound", messageKey: r.messageId, text: r.text, at: r.at }).catch((e) =>
    logger.warn("inbox.after_reply_ashby_failed", { conversationId: r.conversationId, error: (e as Error).message }),
  );
}
