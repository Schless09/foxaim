import "server-only";
/**
 * Creating campaigns and saving their sequences, shared by the app's server
 * actions (createCampaign, saveSteps) and the public API (create_campaign,
 * save_campaign_steps). Callers check permissions and validate first; these
 * functions only write, always scoped to the campaign's workspace.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { check, UserFacingError } from "@/lib/actions";
import { normalizeSenderRule } from "@/lib/campaigns/step-senders";
import { isAppendOnly, type StepInput } from "@/lib/campaigns/sequence";
import { STEP_TRACKS, TRACK_LABEL, type CampaignTriggers, type StepTrack } from "@/lib/campaigns/triggers";
import type { CampaignAudience } from "@/lib/campaigns/audience";
import type { CampaignStatus } from "@/lib/db/types";

/** The starter sequence a new campaign gets when no steps are given. */
export const STARTER_STEPS: (StepInput & { track: StepTrack })[] = [
  { action: "connection_request", delay_minutes: 0, track: "main", body: "{SPIN}Hi|Hey{ENDSPIN} {{first_name}}, I came across your profile and would love to connect." },
  { action: "message", delay_minutes: 60 * 24, track: "main", body: "Thanks for connecting, {{first_name}}!" },
];

/** Inserts a draft campaign with the starter sequence. Returns its id. */
export async function insertCampaign(
  db: SupabaseClient,
  args: { workspaceId: string; userId: string; name: string; audience: CampaignAudience; description?: string | null },
): Promise<{ id: string }> {
  const { data: ws } = await db.from("workspace_settings").select("default_timezone").eq("workspace_id", args.workspaceId).maybeSingle();
  const data = check(
    await db
      .from("campaigns")
      .insert({ workspace_id: args.workspaceId, name: args.name, status: "draft", audience: args.audience, description: args.description ?? null, created_by: args.userId, timezone: ws?.default_timezone ?? "UTC" })
      .select("id")
      .single(),
  ) as { id: string };
  check(
    await db.from("campaign_steps").insert(
      STARTER_STEPS.map((s, position) => ({ workspace_id: args.workspaceId, campaign_id: data.id, position, action: s.action, delay_minutes: s.delay_minutes, body: s.body, track: s.track })),
    ),
  );
  return data;
}

const trackName = (t: StepTrack) => (t === "main" ? "the main sequence" : TRACK_LABEL[t]);

/**
 * Replaces a campaign's sequence with `steps` (already validated and ordered by
 * track) and saves the trigger settings. Steps with an id update that step;
 * the rest are inserted; steps no longer listed are deleted. Once prospects are
 * on a track, its structure is frozen: steps can only be added at the end.
 */
export async function persistCampaignSteps(
  db: SupabaseClient,
  campaign: { id: string; workspace_id: string; status: CampaignStatus },
  steps: (StepInput & { track: StepTrack })[],
  triggers: CampaignTriggers,
) {
  const id = campaign.id;
  const { data: existing } = await db.from("campaign_steps").select("id, action, position, track").eq("campaign_id", id).eq("workspace_id", campaign.workspace_id).order("position");

  if (campaign.status !== "draft") {
    for (const track of STEP_TRACKS) {
      const before = (existing ?? []).filter((s) => (s.track ?? "main") === track);
      const after = steps.filter((s) => s.track === track);
      if (isAppendOnly(before, after)) continue;
      let q = db.from("campaign_prospects").select("id", { count: "exact", head: true }).eq("campaign_id", id).eq("track", track);
      if (track === "main") q = q.gt("current_step", 0);
      const { count } = await q;
      if ((count ?? 0) > 0) throw new UserFacingError(`Prospects are already on “${trackName(track)}”. You can edit its messages and delays and add steps at the end, but not remove or reorder its steps.`);
    }
  }

  const existingIds = new Set((existing ?? []).map((s) => s.id as string));
  if (steps.some((s) => s.id && !existingIds.has(s.id))) throw new UserFacingError("A step id doesn't belong to this campaign.");
  const keepIds = steps.map((s) => s.id).filter(Boolean) as string[];
  const toDelete = [...existingIds].filter((sid) => !keepIds.includes(sid));
  if (toDelete.length) check(await db.from("campaign_steps").delete().eq("campaign_id", id).in("id", toDelete));
  // positions are a deferrable unique constraint; shift existing out of the way first
  for (const s of steps.filter((x) => x.id)) check(await db.from("campaign_steps").update({ position: 1000 + steps.indexOf(s) }).eq("id", s.id!).eq("campaign_id", id));
  for (const [i, s] of steps.entries()) {
    const smart = s.action === "handoff" && s.ai_mode === "smart";
    const row = {
      action: s.action,
      delay_minutes: s.delay_minutes,
      body: s.body,
      subject: s.subject ?? null,
      template_id: s.template_id ?? null,
      position: i,
      track: s.track,
      ai_mode: s.ai_mode && ["message", "inmail", "email"].includes(s.action) ? s.ai_mode : smart ? "smart" : null,
      ai_instructions: smart ? s.ai_instructions?.trim() || null : null,
      owner_campaign_id: smart ? s.owner_campaign_id ?? null : null,
      ...normalizeSenderRule(s),
    };
    if (s.id) check(await db.from("campaign_steps").update(row).eq("id", s.id).eq("campaign_id", id));
    else check(await db.from("campaign_steps").insert({ ...row, workspace_id: campaign.workspace_id, campaign_id: id }));
  }
  // stop_on_reply is kept for API readers: true when a LinkedIn reply ends the main sequence.
  check(await db.from("campaigns").update({ ...triggers, stop_on_reply: triggers.on_linkedin_reply !== "continue" }).eq("id", id).eq("workspace_id", campaign.workspace_id));
}
