import "server-only";
/**
 * The full LinkedIn profile of each prospect, kept up to date:
 *  - saved on every profile read the engine already makes (invitation, visit,
 *    message), so it costs no extra LinkedIn request;
 *  - refreshed before RecruiterBrain picks a play when missing or stale: a Unipile read
 *    within the sender's daily limit first, else HarvestAPI.
 * A new current employer between two reads is recorded as a job_change signal
 * and wakes any lead RecruiterBrain is waiting on.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { createAdminClient } from "@/lib/supabase/admin";
import { getUnipile } from "@/lib/unipile";
import { logger } from "@/lib/logger";
import type { UnipileUserProfile } from "@/lib/unipile/types";
import type { Prospect } from "@/lib/db/types";
import { employerKey, positionsFromUnipile, snapshotFromHarvest, snapshotFromUnipile, type Position, type ProfileSnapshot } from "./positions";
import { harvestConfigured, harvestProfile } from "./harvest";
import { wakeWaiting } from "./wake";

export type ProfileRow = {
  prospect_id: string;
  source: "unipile" | "harvest";
  headline: string | null;
  location: string | null;
  about: string | null;
  positions: Position[];
  read_at: string;
};

const COLS = "prospect_id, source, headline, location, about, positions, read_at";

export async function loadProfile(workspaceId: string, prospectId: string, db: SupabaseClient = createAdminClient()): Promise<ProfileRow | null> {
  const { data } = await db.from("prospect_profiles").select(`${COLS}, raw`).eq("workspace_id", workspaceId).eq("prospect_id", prospectId).maybeSingle();
  if (!data) return null;
  const { raw, ...row } = data as ProfileRow & { raw?: unknown };
  // Work history is re-read from the saved Unipile response, so a parsing fix
  // (e.g. Unipile's "10/01/2026" dates) applies to profiles read before it.
  if (row.source === "unipile" && raw && typeof raw === "object") {
    const positions = positionsFromUnipile(raw as UnipileUserProfile);
    if (positions.length) row.positions = positions;
  }
  return row;
}

/**
 * Saves a profile read. A read without work history never replaces one with
 * it (Unipile may reject the experience section). Returns whether it saved.
 */
export async function saveProspectProfile(args: {
  workspaceId: string;
  prospectId: string;
  providerId?: string | null;
  source: "unipile" | "harvest";
  snapshot: ProfileSnapshot;
  raw: unknown;
  now?: Date;
}): Promise<{ saved: boolean; jobChange: { from: string | null; to: string | null } | null }> {
  const admin = createAdminClient();
  const now = args.now ?? new Date();
  const prev = await loadProfile(args.workspaceId, args.prospectId, admin);
  if (!args.snapshot.positions.length && prev?.positions?.length) return { saved: false, jobChange: null };

  const before = prev?.positions?.find((p) => p.current) ?? null;
  const after = args.snapshot.positions.find((p) => p.current) ?? null;
  const fromKey = employerKey(before);
  const toKey = employerKey(after);
  const jobChange = fromKey && toKey && fromKey !== toKey ? { from: before?.company ?? null, to: after?.company ?? null } : null;

  const { error } = await admin.from("prospect_profiles").upsert(
    {
      workspace_id: args.workspaceId,
      prospect_id: args.prospectId,
      provider_id: args.providerId ?? null,
      source: args.source,
      headline: args.snapshot.headline,
      location: args.snapshot.location,
      about: args.snapshot.about,
      positions: args.snapshot.positions,
      raw: args.raw ?? null,
      read_at: now.toISOString(),
    },
    { onConflict: "prospect_id" },
  );
  if (error) throw new Error(`prospect_profiles upsert failed: ${error.message}`);

  if (jobChange) {
    const { error: sigErr } = await admin.from("prospect_signals").upsert(
      { workspace_id: args.workspaceId, prospect_id: args.prospectId, kind: "job_change", dedupe_key: toKey!, detail: { ...jobChange, title: after?.title ?? null }, occurred_at: now.toISOString() },
      { onConflict: "prospect_id,kind,dedupe_key", ignoreDuplicates: true },
    );
    if (sigErr) logger.warn("intel.signal_failed", { prospect: args.prospectId, error: sigErr.message });
    await wakeWaiting(args.workspaceId, args.prospectId, "job_change", now);
  }
  return { saved: true, jobChange };
}

/** The engine read a profile anyway (invitation, visit, message): keep all of it. Best effort. */
export async function saveUnipileRead(workspaceId: string, prospectId: string | null | undefined, profile: UnipileUserProfile): Promise<void> {
  if (!prospectId) return;
  await saveProspectProfile({ workspaceId, prospectId, providerId: profile.id, source: "unipile", snapshot: snapshotFromUnipile(profile), raw: profile });
}

export const PROFILE_MAX_AGE_DAYS = 60;

/**
 * The prospect's profile, read again when missing, without work history, or
 * older than `maxAgeDays`. Unipile first (one read within the sender's daily
 * action limit), then HarvestAPI. Never throws: falls back to what's stored.
 */
export async function refreshProfile(args: {
  workspaceId: string;
  prospect: Pick<Prospect, "id" | "provider_id" | "public_identifier" | "linkedin_url">;
  accountId?: string | null;
  maxAgeDays?: number;
  now?: Date;
}): Promise<ProfileRow | null> {
  const now = args.now ?? new Date();
  const maxAge = (args.maxAgeDays ?? PROFILE_MAX_AGE_DAYS) * 86400_000;
  const stored = await loadProfile(args.workspaceId, args.prospect.id);
  if (stored?.positions?.length && now.getTime() - Date.parse(stored.read_at) < maxAge) return stored;

  try {
    if (await readViaUnipile(args)) {
      const fresh = await loadProfile(args.workspaceId, args.prospect.id);
      if (fresh?.positions?.length || !harvestConfigured()) return fresh;
    }
  } catch (e) {
    logger.warn("intel.unipile_read_failed", { prospect: args.prospect.id, error: (e as Error).message });
  }
  if (harvestConfigured() && args.prospect.linkedin_url) {
    const element = await harvestProfile(args.prospect.linkedin_url);
    if (element) {
      try {
        await saveProspectProfile({ workspaceId: args.workspaceId, prospectId: args.prospect.id, providerId: args.prospect.provider_id, source: "harvest", snapshot: snapshotFromHarvest(element), raw: element, now });
        return await loadProfile(args.workspaceId, args.prospect.id);
      } catch (e) {
        logger.warn("intel.harvest_save_failed", { prospect: args.prospect.id, error: (e as Error).message });
      }
    }
  }
  return (await loadProfile(args.workspaceId, args.prospect.id)) ?? stored;
}

async function readViaUnipile(args: { workspaceId: string; prospect: Pick<Prospect, "id" | "provider_id" | "public_identifier">; accountId?: string | null }): Promise<boolean> {
  const ident = args.prospect.provider_id ?? args.prospect.public_identifier;
  if (!args.accountId || !ident) return false;
  const admin = createAdminClient();
  const { data: acc } = await admin.from("linkedin_accounts").select("id, unipile_account_id, status, deleted_at").eq("id", args.accountId).eq("workspace_id", args.workspaceId).maybeSingle();
  const a = acc as { id: string; unipile_account_id: string; status: string; deleted_at: string | null } | null;
  if (!a || a.deleted_at || a.status !== "running") return false;
  // Reads count toward the account's daily action limit, like sends.
  const { data: granted, error } = await admin.rpc("engine_consume_profile_reads", { p_account_id: a.id, p_wanted: 1 });
  if (error || Number(granted ?? 0) < 1) return false;
  const profile = await getUnipile().getUserProfile(a.unipile_account_id, ident, { withExperience: true });
  const r = await saveProspectProfile({ workspaceId: args.workspaceId, prospectId: args.prospect.id, providerId: profile.id, source: "unipile", snapshot: snapshotFromUnipile(profile), raw: profile });
  return r.saved;
}
