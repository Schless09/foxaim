import "server-only";
/**
 * Dover (Procense): when someone replies interested, add them to the Dover job
 * in their campaign's job link, with the conversation so far. Workspaces opt in
 * with a Dover key (Settings). Once per conversation: Dover's API can't add
 * notes later. A manual "Add to Dover" retries a failed or skipped add.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { addDoverCandidate, listDoverJobs } from "@/lib/dover/client";
import { doverComments, doverJobIdFromLink, splitName } from "@/lib/dover/match";

export type DoverStatus = { enabled: boolean; status: "pending" | "added" | "skipped" | "failed" | null; error: string | null; jobId: string | null };

export async function doverStatus(conversationId: string): Promise<DoverStatus> {
  const admin = createAdminClient();
  const { data: c } = await admin.from("conversations").select("workspace_id").eq("id", conversationId).maybeSingle();
  if (!c) return { enabled: false, status: null, error: null, jobId: null };
  const [{ data: ws }, { data: row }] = await Promise.all([
    admin.from("workspace_settings").select("dover_key_env").eq("workspace_id", c.workspace_id).maybeSingle(),
    admin.from("dover_candidate_syncs").select("status, error, job_id").eq("conversation_id", conversationId).maybeSingle(),
  ]);
  return { enabled: Boolean(ws?.dover_key_env), status: (row?.status as DoverStatus["status"]) ?? null, error: (row?.error as string | null) ?? null, jobId: (row?.job_id as string | null) ?? null };
}

export async function addConversationToDover(conversationId: string, trigger: "interested" | "manual"): Promise<DoverStatus> {
  const admin = createAdminClient();
  const { data: c } = await admin
    .from("conversations")
    .select("id, workspace_id, channel, attendee_name, attendee_profile_url, lead_email, mailbox, account_id, campaign_id, external_campaign_id, external_campaign_name, prospect_id")
    .eq("id", conversationId)
    .maybeSingle();
  if (!c) return { enabled: false, status: null, error: null, jobId: null };
  const { data: ws } = await admin.from("workspace_settings").select("dover_key_env").eq("workspace_id", c.workspace_id).maybeSingle();
  const keyEnv = ws?.dover_key_env as string | null;
  if (!keyEnv) return { enabled: false, status: null, error: null, jobId: null };

  // Claim: one add per conversation. A manual click may retry a failed or skipped one.
  const { data: existing } = await admin.from("dover_candidate_syncs").select("id, status").eq("conversation_id", c.id).maybeSingle();
  let claimId: string | undefined;
  if (existing) {
    if (trigger !== "manual" || !["failed", "skipped"].includes(existing.status as string)) return doverStatus(c.id as string);
    const { data: re } = await admin.from("dover_candidate_syncs").update({ status: "pending", error: null, trigger }).eq("id", existing.id).in("status", ["failed", "skipped"]).select("id");
    claimId = re?.[0]?.id as string | undefined;
  } else {
    const { data: ins } = await admin
      .from("dover_candidate_syncs")
      .upsert({ workspace_id: c.workspace_id, conversation_id: c.id, trigger }, { onConflict: "conversation_id", ignoreDuplicates: true })
      .select("id");
    claimId = ins?.[0]?.id as string | undefined;
  }
  if (!claimId) return doverStatus(c.id as string);

  const finish = async (patch: { status: "added" | "skipped" | "failed"; error?: string | null; job_id?: string | null }) => {
    await admin.from("dover_candidate_syncs").update({ error: null, ...patch }).eq("id", claimId);
    return doverStatus(c.id as string);
  };

  try {
    const [{ data: camp }, { data: ext }, { data: p }, { data: acc }, { data: msgs }] = await Promise.all([
      c.campaign_id ? admin.from("campaigns").select("name, job_link").eq("id", c.campaign_id).maybeSingle() : Promise.resolve({ data: null }),
      c.external_campaign_id ? admin.from("external_campaigns").select("name, job_link").eq("id", c.external_campaign_id).maybeSingle() : Promise.resolve({ data: null }),
      c.prospect_id ? admin.from("prospects").select("first_name, last_name, email, linkedin_url").eq("id", c.prospect_id).maybeSingle() : Promise.resolve({ data: null }),
      c.account_id ? admin.from("linkedin_accounts").select("display_name").eq("id", c.account_id).maybeSingle() : Promise.resolve({ data: null }),
      admin.from("messages").select("direction, body, sent_at").eq("conversation_id", c.id).order("sent_at", { ascending: true }).limit(60),
    ]);
    const jobLink = (camp?.job_link as string | null) ?? (ext?.job_link as string | null);
    const jobId = doverJobIdFromLink(jobLink);
    if (!jobId) return finish({ status: "skipped", error: "The campaign has no Dover job link (Reply settings → Job link)" });
    const jobs = await listDoverJobs(keyEnv);
    if (!jobs.some((j) => j.id === jobId)) return finish({ status: "failed", job_id: jobId, error: "That job link isn't an open job in this Dover account" });

    const email = ((c.lead_email as string | null) ?? (p?.email as string | null) ?? null)?.toLowerCase() ?? null;
    const linkedInUrl = (c.attendee_profile_url as string | null) ?? (p?.linkedin_url as string | null) ?? null;
    if (!email && !linkedInUrl) return finish({ status: "skipped", job_id: jobId, error: "No email or LinkedIn URL for this person" });
    const name = p?.first_name ? { first: p.first_name as string, last: (p.last_name as string | null) || "-" } : splitName(c.attendee_name as string | null, email);
    const r = await addDoverCandidate(keyEnv, {
      jobId,
      firstName: name.first,
      lastName: name.last,
      email,
      linkedInUrl,
      comments: doverComments({
        campaign: (camp?.name as string | null) ?? (ext?.name as string | null) ?? (c.external_campaign_name as string | null),
        channel: c.channel as "linkedin" | "instantly",
        via: (acc?.display_name as string | null) ?? (c.mailbox as string | null),
        profileUrl: linkedInUrl,
        items: (msgs ?? []).filter((m) => (m.body as string)?.trim()).map((m) => ({ direction: m.direction as "inbound" | "outbound", text: m.body as string, at: m.sent_at as string })),
      }),
    });
    return r.ok ? finish({ status: "added", job_id: jobId }) : finish({ status: "failed", job_id: jobId, error: r.reason.slice(0, 500) });
  } catch (e) {
    logger.warn("dover.add_failed", { conversation: c.id, error: (e as Error).message });
    return finish({ status: "failed", error: (e as Error).message.slice(0, 500) });
  }
}
