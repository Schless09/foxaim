import "server-only";
/**
 * One-click replies for a conversation: the workspace's quick-reply templates
 * (Templates marked "Use as: Quick reply"), the campaign's default first, and a
 * soft reject. Templates can use {{first_name}}, {{last_name}}, {{company}},
 * {{job_title}}, {{sender_first_name}} and {{job_link}} (the campaign's job link).
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { replySubject } from "@/lib/instantly/payload";
import { renderReply } from "./render-reply";
import { SOFT_REJECT_DEFAULT, greetingName } from "./soft-reject";
import type { CampaignAudience } from "@/lib/campaigns/audience";

export type QuickReply = { id: string; name: string; isDefault: boolean };

export type ConversationContext = {
  id: string;
  workspaceId: string;
  channel: "linkedin" | "instantly";
  attendeeName: string | null;
  subject: string | null;
  campaign: { name: string; audience: CampaignAudience | null; replyTemplateId: string | null; jobLink: string | null; aiBrief: string | null } | null;
  senderName: string | null;
  prospect: { first_name: string | null; last_name: string | null; company: string | null; job_title: string | null } | null;
};

/** Everything a template or a draft needs to know about a conversation. */
export async function conversationContext(conversationId: string): Promise<ConversationContext | null> {
  const admin = createAdminClient();
  const { data: c } = await admin
    .from("conversations")
    .select("id, workspace_id, channel, attendee_name, subject, campaign_id, external_campaign_id, account_id, mailbox, prospect_id")
    .eq("id", conversationId)
    .maybeSingle();
  if (!c) return null;
  const [camp, ext, acc, prospect] = await Promise.all([
    c.campaign_id ? admin.from("campaigns").select("name, audience, reply_template_id, job_link, ai_brief").eq("id", c.campaign_id).maybeSingle() : Promise.resolve({ data: null }),
    c.external_campaign_id ? admin.from("external_campaigns").select("name, audience, reply_template_id, job_link, ai_brief").eq("id", c.external_campaign_id).maybeSingle() : Promise.resolve({ data: null }),
    c.account_id ? admin.from("linkedin_accounts").select("display_name").eq("id", c.account_id).maybeSingle() : Promise.resolve({ data: null }),
    c.prospect_id ? admin.from("prospects").select("first_name, last_name, company, job_title").eq("id", c.prospect_id).maybeSingle() : Promise.resolve({ data: null }),
  ]);
  const k = (camp.data ?? ext.data) as { name: string; audience: CampaignAudience | null; reply_template_id: string | null; job_link: string | null; ai_brief: string | null } | null;
  return {
    id: c.id as string,
    workspaceId: c.workspace_id as string,
    channel: c.channel as "linkedin" | "instantly",
    attendeeName: c.attendee_name as string | null,
    subject: c.subject as string | null,
    campaign: k ? { name: k.name, audience: k.audience, replyTemplateId: k.reply_template_id, jobLink: k.job_link, aiBrief: k.ai_brief } : null,
    senderName: (acc.data?.display_name as string | null) ?? null,
    prospect: (prospect.data as ConversationContext["prospect"]) ?? null,
  };
}

/** The workspace's quick replies, the campaign's default first. */
export async function quickReplies(ctx: ConversationContext): Promise<QuickReply[]> {
  const { data } = await createAdminClient().from("templates").select("id, name").eq("workspace_id", ctx.workspaceId).eq("reply_use", "reply").is("deleted_at", null).order("name");
  const def = ctx.campaign?.replyTemplateId ?? null;
  return (data ?? [])
    .map((t) => ({ id: t.id as string, name: t.name as string, isDefault: t.id === def }))
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
}

function vars(ctx: ConversationContext) {
  const [first, ...rest] = (ctx.attendeeName ?? "").trim().split(/\s+/);
  return {
    first_name: ctx.prospect?.first_name || greetingName(first),
    last_name: ctx.prospect?.last_name || rest.join(" ") || "",
    company: ctx.prospect?.company ?? "",
    job_title: ctx.prospect?.job_title ?? "",
    custom: { sender_first_name: greetingName(ctx.senderName ?? ""), job_link: ctx.campaign?.jobLink ?? "" },
  };
}

/** Renders text with the conversation's variables. Missing values never show as "{{...}}" and never blank the others. */
export function renderForConversation(ctx: ConversationContext, text: string): string {
  return renderReply(text, vars(ctx), ctx.id).text;
}

export type ComposedDraft = { body: string; subject: string | null; source: "template" | "soft_reject"; templateId: string | null; /** Something the person sending should know, e.g. the JD line was left out. */ notice?: string };

/** A quick reply's text for this conversation. */
export async function composeTemplate(ctx: ConversationContext, templateId: string): Promise<ComposedDraft | null> {
  const { data: t } = await createAdminClient().from("templates").select("id, body, subject").eq("id", templateId).eq("workspace_id", ctx.workspaceId).is("deleted_at", null).maybeSingle();
  if (!t) return null;
  const r = renderReply(t.body as string, vars(ctx), ctx.id);
  return {
    body: r.text,
    subject: ctx.channel === "instantly" ? replySubject(ctx.subject) : null,
    source: "template",
    templateId: t.id as string,
    ...(r.missingJobLink ? { notice: `${ctx.campaign ? `"${ctx.campaign.name}" has no job link` : "This conversation has no campaign job link"}, so that line was left out of the draft. Add the link in the Unibox campaign settings, or use Edit to paste it in.` } : {}),
  };
}

/** The soft reject: the workspace's own template if it has one, else the default for the campaign's audience. */
export async function composeSoftReject(ctx: ConversationContext): Promise<ComposedDraft> {
  const { data: t } = await createAdminClient().from("templates").select("id, body").eq("workspace_id", ctx.workspaceId).eq("reply_use", "soft_reject").is("deleted_at", null).order("updated_at", { ascending: false }).limit(1).maybeSingle();
  let text = (t?.body as string | undefined) ?? SOFT_REJECT_DEFAULT[ctx.campaign?.audience ?? "recruiting"];
  // Without a name, "there, sorry ..." reads oddly: start with "Sorry ..." instead.
  if (!t && vars(ctx).first_name === "there") text = text.replace(/^\{\{first_name\}\}, sorry/, "Sorry");
  return { body: renderForConversation(ctx, text), subject: ctx.channel === "instantly" ? replySubject(ctx.subject) : null, source: "soft_reject", templateId: (t?.id as string) ?? null };
}

/** Saves the conversation's working draft (shared by the Unibox and Slack). */
export async function saveDraft(conversationId: string, d: { body: string; subject: string | null; source: "ai" | "template" | "soft_reject" | "manual"; templateId?: string | null }) {
  await createAdminClient()
    .from("conversations")
    .update({ draft_body: d.body.slice(0, 8000), draft_subject: d.subject, draft_source: d.source, draft_template_id: d.templateId ?? null, draft_updated_at: new Date().toISOString() })
    .eq("id", conversationId);
}

export async function clearDraft(conversationId: string) {
  await createAdminClient().from("conversations").update({ draft_body: null, draft_subject: null, draft_source: null, draft_template_id: null, draft_updated_at: null }).eq("id", conversationId);
}
