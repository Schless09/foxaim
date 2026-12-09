import "server-only";
/**
 * Dover logging (workspaces that connected Dover in Settings), through Dover's
 * MCP server:
 *
 *   - Someone replies interested (or a person clicks "Add to Dover"): find them
 *     in Dover by email (or by name, confirmed by LinkedIn), else add them to the
 *     Dover job in their campaign's job link, in its "Responded" stage. The
 *     first note carries the whole conversation so far.
 *   - From then on, every reply and every answer is a note on that candidate.
 *   - People never added (not interested, no job link) stay out of Dover.
 *
 * Each message is noted once (dover_reply_logs claims it first). Never throws
 * from the reply path.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { normalizeLinkedIn } from "@/lib/ashby/match";
import { DoverNotConnected, withDover, type DoverCall } from "@/lib/dover/mcp";
import { atsWorkspaceFor } from "./ats-workspace";
import { addedCandidateId, doverComments, doverJobIdFromLink, doverNote, pickCandidate, responseStageId, splitName } from "@/lib/dover/match";

export type DoverStatus = {
  connected: boolean;
  status: "pending" | "added" | "found" | "skipped" | "failed" | null;
  error: string | null;
  candidateUrl: string | null;
};

type Conv = {
  id: string; workspace_id: string; channel: "linkedin" | "instantly"; attendee_name: string | null; attendee_profile_url: string | null; lead_email: string | null;
  mailbox: string | null; account_id: string | null; campaign_id: string | null; external_campaign_id: string | null; external_campaign_name: string | null; prospect_id: string | null;
};

async function connected(workspaceId: string): Promise<boolean> {
  const { data } = await createAdminClient().from("dover_connections").select("workspace_id").eq("workspace_id", workspaceId).maybeSingle();
  return Boolean(data);
}

/** Whose Dover this conversation uses: its workspace's, or (an SDR workspace) its client's. Null when neither is connected. */
const doverWorkspace = (c: Conv) => atsWorkspaceFor(c, connected);

export async function doverStatus(conversationId: string): Promise<DoverStatus> {
  const admin = createAdminClient();
  const c = await loadConv(conversationId);
  if (!c || !(await doverWorkspace(c))) return { connected: false, status: null, error: null, candidateUrl: null };
  const { data: row } = await admin.from("dover_candidate_syncs").select("status, error, candidate_url").eq("conversation_id", conversationId).maybeSingle();
  return { connected: true, status: (row?.status as DoverStatus["status"]) ?? null, error: (row?.error as string | null) ?? null, candidateUrl: (row?.candidate_url as string | null) ?? null };
}

async function details(c: Conv) {
  const admin = createAdminClient();
  const [{ data: camp }, { data: ext }, { data: p }, { data: acc }] = await Promise.all([
    c.campaign_id ? admin.from("campaigns").select("name, job_link").eq("id", c.campaign_id).maybeSingle() : Promise.resolve({ data: null }),
    c.external_campaign_id ? admin.from("external_campaigns").select("name, job_link").eq("id", c.external_campaign_id).maybeSingle() : Promise.resolve({ data: null }),
    c.prospect_id ? admin.from("prospects").select("first_name, last_name, email, linkedin_url").eq("id", c.prospect_id).maybeSingle() : Promise.resolve({ data: null }),
    c.account_id ? admin.from("linkedin_accounts").select("display_name").eq("id", c.account_id).maybeSingle() : Promise.resolve({ data: null }),
  ]);
  const email = (c.lead_email ?? (p?.email as string | null) ?? null)?.toLowerCase() ?? null;
  return {
    email,
    linkedIn: c.attendee_profile_url ?? (p?.linkedin_url as string | null) ?? null,
    name: p?.first_name ? { first: p.first_name as string, last: (p.last_name as string | null) || "-" } : splitName(c.attendee_name, email),
    fullName: c.attendee_name ?? [p?.first_name, p?.last_name].filter(Boolean).join(" "),
    campaign: (camp?.name as string | null) ?? (ext?.name as string | null) ?? c.external_campaign_name,
    jobId: doverJobIdFromLink((camp?.job_link as string | null) ?? (ext?.job_link as string | null)),
    via: (acc?.display_name as string | null) ?? c.mailbox,
  };
}
type Details = Awaited<ReturnType<typeof details>>;

/** The person in Dover: by email, else by exact name confirmed by their LinkedIn URL. */
async function findInDover(call: DoverCall, d: Details) {
  if (d.email) return pickCandidate(await call("find_candidate", { email: d.email, limit: 10 }), { email: d.email, jobId: d.jobId });
  const li = normalizeLinkedIn(d.linkedIn);
  if (!li || !d.fullName.trim()) return null;
  const found = (await call<{ candidates?: { id: string; name?: string; url?: string; job?: { id?: string } }[] }>("find_candidate", { query: d.fullName.trim(), limit: 5 })).candidates ?? [];
  for (const r of found.filter((x) => (x.name ?? "").trim().toLowerCase() === d.fullName.trim().toLowerCase()).slice(0, 3)) {
    const full = await call<Record<string, unknown>>("get_candidate", { candidate_id: r.id });
    const links = JSON.stringify(full).match(/linkedin\.com\/in\/[^"\s?#]+/gi) ?? [];
    if (links.some((l) => normalizeLinkedIn(l) === li)) return { id: r.id, url: r.url ?? null };
  }
  return null;
}

async function transcript(conversationId: string) {
  const { data } = await createAdminClient().from("messages").select("direction, body, sent_at").eq("conversation_id", conversationId).order("sent_at", { ascending: true }).limit(60);
  return (data ?? []).filter((m) => (m.body as string)?.trim()).map((m) => ({ direction: m.direction as "inbound" | "outbound", text: m.body as string, at: m.sent_at as string }));
}

/**
 * Makes sure the person is in Dover (finding or adding them) and writes the
 * conversation so far as the first note. Returns the candidate id or why not.
 */
async function ensureCandidate(call: DoverCall, c: Conv, d: Details, trigger: "interested" | "manual"): Promise<{ id: string } | { skipped: string }> {
  const admin = createAdminClient();
  const { data: row } = await admin.from("dover_candidate_syncs").select("id, status, candidate_id").eq("conversation_id", c.id).maybeSingle();
  if (row?.candidate_id) return { id: row.candidate_id as string };
  if (!d.email && !d.linkedIn) return { skipped: "No email or LinkedIn URL for this person" };

  let created = false;
  let found = await findInDover(call, d);
  if (!found) {
    if (!d.jobId) {
      await admin.from("dover_candidate_syncs").upsert({ workspace_id: c.workspace_id, conversation_id: c.id, trigger, status: "skipped", error: "The campaign has no Dover job link (Reply settings → Job link)" }, { onConflict: "conversation_id" });
      return { skipped: "no job link" };
    }
    const stage = responseStageId(await call("prepare_add_candidate", {}), d.jobId);
    if (!stage) throw new Error("That job link isn't an active job in the connected Dover account");
    const added = await call("add_candidate", {
      job_id: d.jobId,
      pipeline_stage_id: stage,
      first_name: d.name.first.slice(0, 100),
      last_name: d.name.last.slice(0, 100),
      channel: "SOURCED",
      source: c.channel === "instantly" ? "Email outreach" : "LinkedIn",
      ...(d.email ? { email: d.email } : {}),
      ...(d.linkedIn ? { linkedin_profile_url: d.linkedIn.slice(0, 200) } : {}),
    });
    const id = addedCandidateId(added);
    found = id ? { id, url: null } : await findInDover(call, d);
    if (!found) throw new Error("Dover added the candidate but didn't return who it is");
    created = true;
  }
  await call("add_candidate_note", { candidate_id: found.id, content: doverComments({ campaign: d.campaign, channel: c.channel, via: d.via, profileUrl: d.linkedIn, items: await transcript(c.id) }) });
  await admin
    .from("dover_candidate_syncs")
    .upsert({ workspace_id: c.workspace_id, conversation_id: c.id, trigger, status: created ? "added" : "found", created_in_dover: created, candidate_id: found.id, candidate_url: found.url ?? null, job_id: d.jobId, error: null }, { onConflict: "conversation_id" });
  return { id: found.id };
}

async function loadConv(conversationId: string): Promise<Conv | null> {
  const { data } = await createAdminClient()
    .from("conversations")
    .select("id, workspace_id, channel, attendee_name, attendee_profile_url, lead_email, mailbox, account_id, campaign_id, external_campaign_id, external_campaign_name, prospect_id")
    .eq("id", conversationId)
    .maybeSingle();
  return (data as Conv | null) ?? null;
}

/** "Add to Dover" in the Unibox: find or add them now (retries a failed or skipped one). */
export async function addConversationToDover(conversationId: string): Promise<DoverStatus> {
  const c = await loadConv(conversationId);
  const dover = c ? await doverWorkspace(c) : null;
  if (!c || !dover) return { connected: false, status: null, error: null, candidateUrl: null };
  const admin = createAdminClient();
  await admin.from("dover_candidate_syncs").delete().eq("conversation_id", c.id).in("status", ["failed", "skipped"]);
  try {
    const d = await details(c);
    const r = await withDover(dover, (call) => ensureCandidate(call, c, d, "manual"));
    if ("skipped" in r && r.skipped !== "no job link") await admin.from("dover_candidate_syncs").upsert({ workspace_id: c.workspace_id, conversation_id: c.id, trigger: "manual", status: "skipped", error: r.skipped }, { onConflict: "conversation_id" });
  } catch (e) {
    await admin.from("dover_candidate_syncs").upsert({ workspace_id: c.workspace_id, conversation_id: c.id, trigger: "manual", status: "failed", error: (e as Error).message.slice(0, 500) }, { onConflict: "conversation_id" });
  }
  return doverStatus(c.id);
}

/**
 * Logs one message to Dover. An interested inbound reply adds the person
 * first; otherwise only people already in Dover get notes.
 */
export async function logReplyToDover(a: { conversationId: string; direction: "inbound" | "outbound"; messageKey: string; text: string; at: string; intent?: string | null }): Promise<void> {
  const text = a.text.trim();
  if (!text) return;
  const c = await loadConv(a.conversationId);
  const dover = c ? await doverWorkspace(c) : null;
  if (!c || !dover) return;
  const admin = createAdminClient();
  const { data: claim } = await admin
    .from("dover_reply_logs")
    .upsert({ workspace_id: c.workspace_id, conversation_id: c.id, event_key: `${a.direction}:${a.messageKey}` }, { onConflict: "conversation_id,event_key", ignoreDuplicates: true })
    .select("id");
  const claimId = claim?.[0]?.id as string | undefined;
  if (!claimId) return;

  try {
    const d = await details(c);
    const { data: row } = await admin.from("dover_candidate_syncs").select("candidate_id").eq("conversation_id", c.id).maybeSingle();
    const addNow = !row?.candidate_id && a.direction === "inbound" && a.intent === "interested";
    if (!row?.candidate_id && !addNow) {
      await admin.from("dover_reply_logs").update({ status: "skipped", error: "Not in Dover (added when they reply interested, or with Add to Dover)" }).eq("id", claimId);
      return;
    }
    const outcome = await withDover(dover, async (call) => {
      if (addNow) {
        // The first note carries the whole conversation, this message included.
        const r = await ensureCandidate(call, c, d, "interested");
        return "id" in r ? { id: r.id } : { skipped: r.skipped };
      }
      await call("add_candidate_note", { candidate_id: row!.candidate_id, content: doverNote({ direction: a.direction, channel: c.channel, campaign: d.campaign, via: d.via, at: a.at, text }) });
      return { id: row!.candidate_id as string };
    });
    await admin.from("dover_reply_logs").update("id" in outcome ? { status: "logged", candidate_id: outcome.id } : { status: "skipped", error: outcome.skipped }).eq("id", claimId);
  } catch (e) {
    if (e instanceof DoverNotConnected) return void (await admin.from("dover_reply_logs").delete().eq("id", claimId));
    logger.warn("dover.log_failed", { conversation: c.id, error: (e as Error).message });
    await admin.from("dover_reply_logs").update({ status: "failed", error: (e as Error).message.slice(0, 500) }).eq("id", claimId);
  }
}
