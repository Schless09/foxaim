import "server-only";
/**
 * Which workspace's ATS (Dover, Ashby) a conversation logs to. Normally its
 * own. An SDR workspace (e.g. Recruitcha) has none: its campaigns work for a
 * client, and the client is the workspace the campaign hands off to (the
 * FoxAim target of its hand-off step, same company), e.g. Procense for
 * "Procense_Full-stack SWE". Rows (claims, sync state) stay in the
 * conversation's own workspace; only the ATS connection is borrowed.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { FOXAIM_HANDOFF, UUID_RE } from "@/lib/handoffs/shared";

type ConvRef = { workspace_id: string; campaign_id?: string | null; prospect_id?: string | null; account_id?: string | null };

/** The campaign that reached them: the conversation's, else their newest enrollment with this sender. */
async function campaignOf(c: ConvRef): Promise<string | null> {
  if (c.campaign_id) return c.campaign_id;
  if (!c.prospect_id) return null;
  let q = createAdminClient().from("campaign_prospects").select("campaign_id").eq("workspace_id", c.workspace_id).eq("prospect_id", c.prospect_id);
  if (c.account_id) q = q.eq("assigned_account_id", c.account_id);
  const { data } = await q.order("created_at", { ascending: false }).limit(1).maybeSingle();
  return (data?.campaign_id as string | null) ?? null;
}

/** The client workspace a conversation's campaign hands off to (same company), or null. */
export async function clientWorkspaceFor(c: ConvRef): Promise<string | null> {
  const campaignId = await campaignOf(c);
  if (!campaignId) return null;
  const admin = createAdminClient();
  const { data: steps } = await admin.from("campaign_steps").select("subject, body").eq("campaign_id", campaignId).eq("action", "handoff");
  const targets = ((steps ?? []) as { subject: string | null; body: string | null }[])
    .filter((s) => (s.subject ?? "").trim().toUpperCase() === FOXAIM_HANDOFF && UUID_RE.test((s.body ?? "").trim()))
    .map((s) => (s.body as string).trim());
  if (!targets.length) return null;
  const { data: camps } = await admin.from("campaigns").select("workspace_id").in("id", targets);
  const others = [...new Set(((camps ?? []) as { workspace_id: string }[]).map((t) => t.workspace_id).filter((w) => w !== c.workspace_id))];
  if (!others.length) return null;
  const { data: wss } = await admin.from("workspaces").select("id, company_id").in("id", [c.workspace_id, ...others]);
  const company = new Map(((wss ?? []) as { id: string; company_id: string }[]).map((w) => [w.id, w.company_id]));
  return others.find((w) => company.get(w) && company.get(w) === company.get(c.workspace_id)) ?? null;
}

/** The workspace whose ATS to use: the conversation's own when `has` says it's set up there, else its client's when that one is. */
export async function atsWorkspaceFor(c: ConvRef, has: (workspaceId: string) => Promise<boolean>): Promise<string | null> {
  if (await has(c.workspace_id)) return c.workspace_id;
  const client = await clientWorkspaceFor(c);
  return client && (await has(client)) ? client : null;
}
