import "server-only";
/**
 * People: one record per LinkedIn member across all of a company's workspaces
 * (each client is its own workspace). Prospects link to it through
 * prospects.person_id; the database keeps the link (trigger prospects_link_person).
 * See notes/recruiter-brain.md.
 *
 * Suppression: someone who asked not to be contacted, in any workspace, is
 * suppressed everywhere. Marking one prospect do-not-contact suppresses the
 * person and every linked prospect in the database (trigger
 * prospects_suppress_person); suppressEverywhere also stops what is already
 * moving in every workspace: open enrollments, scheduled sends and planned
 * RecruiterBrain follow-ups.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { recordActivity } from "@/lib/audit";

const OPEN = ["unassigned", "pending", "in_progress", "waiting_connection", "paused"];
const SUPPRESSED_PREFIX = "Suppressed everywhere";

/** Every prospect row of the same person (this one included), in any workspace of the company. */
export async function prospectsOfSamePerson(prospectId: string): Promise<{ id: string; workspace_id: string }[]> {
  const admin = createAdminClient();
  const { data: p } = await admin.from("prospects").select("id, workspace_id, person_id").eq("id", prospectId).maybeSingle();
  if (!p) return [];
  if (!p.person_id) return [{ id: p.id as string, workspace_id: p.workspace_id as string }];
  const { data } = await admin.from("prospects").select("id, workspace_id").eq("person_id", p.person_id);
  return (data ?? []) as { id: string; workspace_id: string }[];
}

/**
 * Suppresses a person everywhere: never contacted again, in any campaign, from
 * any account, in any workspace. `reason` is kept on the prospect it came from.
 */
export async function suppressEverywhere(args: { workspaceId: string; prospectId: string; reason: string; except?: string[]; name?: string | null }): Promise<{ prospects: number; enrollments: number }> {
  const admin = createAdminClient();
  const now = new Date().toISOString();
  await admin.from("prospects").update({ do_not_contact: true, do_not_contact_at: now, do_not_contact_reason: args.reason.slice(0, 500) }).eq("id", args.prospectId).eq("workspace_id", args.workspaceId).eq("do_not_contact", false);
  const all = await prospectsOfSamePerson(args.prospectId);
  const ids = all.map((p) => p.id);
  if (!ids.length) return { prospects: 0, enrollments: 0 };
  const { data: cps } = await admin.from("campaign_prospects").select("id").in("prospect_id", ids).in("status", OPEN);
  const open = (cps ?? []).map((c) => c.id as string).filter((id) => !(args.except ?? []).includes(id));
  if (open.length) {
    await admin.from("sending_jobs").update({ status: "cancelled", last_error: "prospect_suppressed", completed_at: now }).in("campaign_prospect_id", open).eq("status", "scheduled");
    await admin.from("campaign_prospects").update({ status: "skipped", last_error: "Do not contact (suppressed everywhere)", next_action_at: null }).in("id", open).in("status", OPEN);
  }
  // Planned RecruiterBrain follow-ups on their conversations, in every workspace.
  const { data: convs } = await admin.from("conversations").select("id").in("prospect_id", ids);
  const convIds = (convs ?? []).map((c) => c.id as string);
  if (convIds.length) await admin.from("reply_plans").update({ status: "cancelled", cancelled_by: "suppressed" }).in("conversation_id", convIds).eq("status", "scheduled");
  const workspaces = [...new Set(all.map((p) => p.workspace_id))];
  for (const ws of workspaces) {
    const here = all.find((p) => p.workspace_id === ws)!;
    await recordActivity({ workspaceId: ws, kind: "do_not_contact", title: `${args.name ?? "A prospect"} is suppressed everywhere: ${args.reason}`.slice(0, 300), prospectId: here.id });
  }
  return { prospects: ids.length, enrollments: open.length };
}

/** Whether the person has ever written to the team, in any workspace (a reply or an inbound message). */
export async function hasWrittenToUs(prospectId: string): Promise<boolean> {
  const admin = createAdminClient();
  const ids = (await prospectsOfSamePerson(prospectId)).map((p) => p.id);
  if (!ids.length) return false;
  const { count: replies } = await admin.from("reply_classifications").select("id", { count: "exact", head: true }).in("prospect_id", ids);
  if ((replies ?? 0) > 0) return true;
  const { data: convs } = await admin.from("conversations").select("id").in("prospect_id", ids);
  const convIds = (convs ?? []).map((c) => c.id as string);
  if (!convIds.length) return false;
  const { count: inbound } = await admin.from("messages").select("id", { count: "exact", head: true }).in("conversation_id", convIds).eq("direction", "inbound");
  return (inbound ?? 0) > 0;
}

/** Lifts a suppression everywhere (a person decided it was wrong). */
export async function unsuppressEverywhere(prospectId: string): Promise<void> {
  const admin = createAdminClient();
  const { data: p } = await admin.from("prospects").select("person_id").eq("id", prospectId).maybeSingle();
  if (p?.person_id) {
    await admin.from("people").update({ suppressed: false, suppressed_at: null, suppressed_reason: null, suppressed_workspace_id: null }).eq("id", p.person_id);
    await admin.from("prospects").update({ do_not_contact: false, do_not_contact_at: null, do_not_contact_reason: null }).eq("person_id", p.person_id);
  } else {
    await admin.from("prospects").update({ do_not_contact: false, do_not_contact_at: null, do_not_contact_reason: null }).eq("id", prospectId);
  }
}

export const isSuppressedEverywhere = (reason: string | null | undefined) => !!reason && reason.startsWith(SUPPRESSED_PREFIX);
