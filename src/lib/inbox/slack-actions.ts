import "server-only";
/**
 * The reply alert's buttons in Slack: quick reply, soft reject, Draft with AI,
 * Edit (a modal), Send and Acknowledge. Only a person whose Slack email belongs
 * to a member of the conversation's workspace can use them, and everything is
 * recorded as theirs. Each handler updates the Slack message in place.
 */
import { revalidatePath } from "next/cache";
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { audit } from "@/lib/audit";
import { hasRole, type WorkspaceRole } from "@/lib/db/types";
import { openSlackModal, respondToSlack, slackUserEmail } from "@/lib/slack";
import { INBOX_ACTIONS, editModal } from "./slack-blocks";
import { clearDraft, composeSoftReject, composeTemplate, conversationContext, saveDraft } from "./templates";
import { draftWithAi } from "./ai-draft";
import { refreshReplyAlert } from "./slack-alert";
import { SendError, sendConversationReply } from "./send";
import { sendToSuggestedRoute } from "@/lib/handoffs";
import { enrollmentFor } from "@/lib/handoffs/route";

export type SlackMember = { userId: string; name: string };

/** The app user behind a Slack user, if they're a member of the workspace. */
export async function slackMember(slackUserId: string, workspaceId: string): Promise<{ ok: true; member: SlackMember } | { ok: false; error: string }> {
  const who = await slackUserEmail(slackUserId);
  if (!who.email) return { ok: false, error: `Couldn't confirm who you are in Recruitcha GTM (${who.error ?? "no email"}). Use “Open in Unibox” instead.` };
  const admin = createAdminClient();
  const { data: profile } = await admin.from("profiles").select("id, full_name, email").ilike("email", who.email).maybeSingle();
  const { data: m } = profile ? await admin.from("workspace_members").select("role").eq("workspace_id", workspaceId).eq("user_id", profile.id).maybeSingle() : { data: null };
  if (!profile || !hasRole(m?.role as WorkspaceRole | undefined, "member")) return { ok: false, error: `Only members of this Recruitcha GTM workspace can answer here, and ${who.email} isn't one.` };
  return { ok: true, member: { userId: profile.id as string, name: ((profile.full_name as string | null) || (profile.email as string)) } };
}

async function workspaceOf(conversationId: string): Promise<string | null> {
  const { data } = await createAdminClient().from("conversations").select("workspace_id").eq("id", conversationId).maybeSingle();
  return (data?.workspace_id as string | undefined) ?? null;
}

/** Edit: open the modal right away (Slack's trigger_id lasts 3 seconds); membership is checked on submit. */
export async function openEditModal(a: { triggerId: string; conversationId: string; channelId: string; ts: string }): Promise<{ ok: boolean; error?: string }> {
  const { data: c } = await createAdminClient().from("conversations").select("id, channel, attendee_name, lead_email, draft_body, draft_subject, subject").eq("id", a.conversationId).maybeSingle();
  if (!c) return { ok: false, error: "This conversation no longer exists." };
  const subject = (c.draft_subject as string | null) ?? (c.subject ? (/^re:/i.test(c.subject as string) ? (c.subject as string) : `Re: ${c.subject}`) : null);
  return openSlackModal(
    a.triggerId,
    editModal({ conversationId: a.conversationId, leadName: (c.attendee_name as string | null) ?? (c.lead_email as string | null) ?? "them", channel: c.channel as "linkedin" | "instantly", body: (c.draft_body as string | null) ?? "", subject, channelId: a.channelId, ts: a.ts }),
  );
}

/** The edit modal was submitted: save the text as the draft. Returns an error to show in the modal, or null. */
export async function saveEditedDraft(a: { slackUserId: string; conversationId: string; body: string; subject: string | null }): Promise<string | null> {
  if (!a.body) return "Write something first";
  const ws = await workspaceOf(a.conversationId);
  if (!ws) return "This conversation no longer exists";
  const who = await slackMember(a.slackUserId, ws);
  if (!who.ok) return who.error;
  await saveDraft(a.conversationId, { body: a.body, subject: a.subject, source: "manual" });
  return null;
}

/** Every other button. Runs after Slack's 3-second acknowledgement; answers through response_url. */
export async function handleInboxAction(a: { actionId: string; conversationId: string; extra: string | null; slackUserId: string; responseUrl: string }): Promise<void> {
  const tell = (text: string) => respondToSlack(a.responseUrl, { response_type: "ephemeral", replace_original: false, text });
  const ws = await workspaceOf(a.conversationId);
  if (!ws) return tell("This conversation no longer exists.");
  const who = await slackMember(a.slackUserId, ws);
  if (!who.ok) return tell(who.error);
  const me = who.member;

  try {
    switch (a.actionId) {
      case INBOX_ACTIONS.template:
      case INBOX_ACTIONS.softReject: {
        const ctx = await conversationContext(a.conversationId);
        if (!ctx) return tell("This conversation no longer exists.");
        const d = a.actionId === INBOX_ACTIONS.softReject ? await composeSoftReject(ctx) : a.extra ? await composeTemplate(ctx, a.extra) : null;
        if (!d) return tell("That template no longer exists.");
        await saveDraft(a.conversationId, d);
        await refreshReplyAlert(a.conversationId);
        return d.notice ? tell(d.notice) : undefined;
      }
      case INBOX_ACTIONS.ai: {
        const ctx = await conversationContext(a.conversationId);
        if (!ctx) return tell("This conversation no longer exists.");
        const r = await draftWithAi(ctx);
        if (!r.ok) return tell(r.error);
        return refreshReplyAlert(a.conversationId);
      }
      case INBOX_ACTIONS.send: {
        const { data: c } = await createAdminClient().from("conversations").select("draft_body, draft_subject, draft_updated_at, status").eq("id", a.conversationId).maybeSingle();
        if (!c?.draft_body) return tell("There's no draft to send. Pick a reply first.");
        // The button carries the draft's version: if it changed since this message was drawn, don't send blind.
        if (a.extra && a.extra !== c.draft_updated_at) {
          await refreshReplyAlert(a.conversationId);
          return tell("The draft changed since you looked at it. Check the updated message, then press Send again.");
        }
        const r = await sendConversationReply({ conversationId: a.conversationId, userId: me.userId, userName: me.name, text: c.draft_body as string, subject: c.draft_subject as string | null, nonce: `slack:${a.conversationId}:${c.draft_updated_at ?? "x"}`, via: "slack" });
        revalidatePath("/unibox");
        if (r.outcome === "unknown") return tell(r.message);
        if (r.outcome === "simulated") return tell("Test mode is on for this workspace: the reply was recorded but not sent.");
        return;
      }
      case INBOX_ACTIONS.handoff: {
        const { data: c } = await createAdminClient().from("conversations").select("prospect_id, account_id").eq("id", a.conversationId).maybeSingle();
        const e = c?.prospect_id ? await enrollmentFor(ws, c.prospect_id as string, c.account_id as string | null) : null;
        if (!e) return tell("This person isn't in a campaign, so there's no hand-off route.");
        const r = await sendToSuggestedRoute({ workspaceId: ws, userId: me.userId, campaignProspectId: e.campaignProspectId });
        revalidatePath("/handoffs");
        revalidatePath("/unibox");
        if (!r.sent.length) return tell(`Hand-off failed: ${r.errors.join("; ") || "nothing was sent"}. You can try again.`);
        await refreshReplyAlert(a.conversationId);
        return tell(`Handed off to ${r.sent.join(" + ")}${r.errors.length ? `. Some of it failed: ${r.errors.join("; ")}` : "."}`);
      }
      case INBOX_ACTIONS.acknowledge: {
        const admin = createAdminClient();
        await admin.from("conversations").update({ status: "archived", unread_count: 0 }).eq("id", a.conversationId);
        await clearDraft(a.conversationId);
        await audit({ workspaceId: ws, actorId: me.userId, action: "conversation.acknowledged", entityType: "conversation", entityId: a.conversationId, metadata: { via: "slack" } });
        revalidatePath("/unibox");
        return refreshReplyAlert(a.conversationId, "acknowledged", `${me.name} in Slack`);
      }
    }
  } catch (e) {
    if (e instanceof SendError) return tell(`Not sent: ${e.message}`);
    logger.error("slack.inbox_action_failed", { action: a.actionId, conversationId: a.conversationId, error: (e as Error).message });
    return tell("Something went wrong. Try again, or use “Open in Unibox”.");
  }
}
