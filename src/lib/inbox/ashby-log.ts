import "server-only";
/**
 * Logs replies to Ashby as candidate notes, for workspaces with an Ashby key
 * (Settings). Inbound replies and our answers, on LinkedIn and by email.
 * Each message is logged once (ashby_reply_logs claims it first).
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { atsWorkspaceFor } from "./ats-workspace";
import { addCandidateNote } from "@/lib/ashby/client";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function ashbyReplyHtml(a: { direction: "inbound" | "outbound"; channel: "linkedin" | "instantly"; campaign: string | null; via: string | null; at: string; profileUrl: string | null; text: string }) {
  const lines = [
    `<b>${a.direction === "inbound" ? "Inbound" : "Outbound"} response: ${a.channel === "instantly" ? "Email via Instantly" : "LinkedIn message"}</b>`,
    `Campaign: ${esc(a.campaign || "Unknown")}`,
    a.via ? `Via: ${esc(a.via)}` : null,
    `${a.direction === "inbound" ? "Received" : "Sent"}: ${esc(a.at)}`,
    a.profileUrl ? `<a href="${esc(a.profileUrl)}">LinkedIn profile</a>` : null,
    `<ul><li>${esc(a.text).replace(/\r?\n/g, "<br>")}</li></ul>`,
  ];
  return lines.filter(Boolean).join("<br>");
}

export async function logReplyToAshby(args: { conversationId: string; direction: "inbound" | "outbound"; messageKey: string; text: string; at: string }): Promise<void> {
  const text = args.text.trim();
  if (!text) return;
  const admin = createAdminClient();
  const { data: c } = await admin
    .from("conversations")
    .select("id, workspace_id, channel, attendee_name, attendee_profile_url, lead_email, mailbox, account_id, campaign_id, external_campaign_name, prospect_id")
    .eq("id", args.conversationId)
    .maybeSingle();
  if (!c) return;
  // Its workspace's Ashby, or (an SDR workspace) its client's.
  const keyEnvOf = async (workspaceId: string) => {
    const { data: ws } = await admin.from("workspace_settings").select("ashby_key_env").eq("workspace_id", workspaceId).maybeSingle();
    return (ws?.ashby_key_env as string | null) || null;
  };
  const ashbyWs = await atsWorkspaceFor(c as { workspace_id: string; campaign_id: string | null; prospect_id: string | null; account_id: string | null }, async (w) => Boolean(await keyEnvOf(w)));
  const keyEnv = ashbyWs ? await keyEnvOf(ashbyWs) : null;
  if (!keyEnv) return;

  const { data: claim } = await admin
    .from("ashby_reply_logs")
    .upsert({ workspace_id: c.workspace_id, conversation_id: c.id, event_key: `${args.direction}:${args.messageKey}` }, { onConflict: "conversation_id,event_key", ignoreDuplicates: true })
    .select("id");
  const claimId = claim?.[0]?.id as string | undefined;
  if (!claimId) return; // already logged (or being logged)

  try {
    const [{ data: acc }, { data: camp }, { data: p }] = await Promise.all([
      c.account_id ? admin.from("linkedin_accounts").select("display_name").eq("id", c.account_id).maybeSingle() : Promise.resolve({ data: null }),
      c.campaign_id ? admin.from("campaigns").select("name").eq("id", c.campaign_id).maybeSingle() : Promise.resolve({ data: null }),
      c.prospect_id ? admin.from("prospects").select("email, linkedin_url").eq("id", c.prospect_id).maybeSingle() : Promise.resolve({ data: null }),
    ]);
    const profileUrl = (c.attendee_profile_url as string | null) ?? ((p?.linkedin_url as string | null) ?? null);
    const r = await addCandidateNote(
      keyEnv,
      { name: (c.attendee_name as string | null) ?? "", email: ((c.lead_email as string | null) ?? (p?.email as string | null) ?? null)?.toLowerCase() ?? null, linkedInUrl: profileUrl },
      ashbyReplyHtml({
        direction: args.direction,
        channel: c.channel as "linkedin" | "instantly",
        campaign: (camp?.name as string | null) ?? (c.external_campaign_name as string | null),
        via: (acc?.display_name as string | null) ?? (c.mailbox as string | null),
        at: args.at,
        profileUrl,
        text,
      }),
      args.at,
    );
    await admin
      .from("ashby_reply_logs")
      .update(r.ok ? { status: "logged", candidate_id: r.candidateId, note_id: r.noteId } : { status: r.skipped ? "skipped" : "failed", error: r.reason })
      .eq("id", claimId);
  } catch (e) {
    logger.warn("ashby.log_failed", { conversation: c.id, error: (e as Error).message });
    // Release the claim so the next reply or a retry can log it.
    await admin.from("ashby_reply_logs").delete().eq("id", claimId);
  }
}
