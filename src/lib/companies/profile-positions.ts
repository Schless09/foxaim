import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { UnipileUserProfile } from "@/lib/unipile/types";
import { currentPosition } from "./experience";

/**
 * Saves the member's current position from a full profile read (one the
 * engine already makes before an invitation or visit, so it costs no extra
 * LinkedIn request). The database queues them for re-matching; the next
 * company-matching run then prefers this over their headline.
 * Returns whether anything was saved.
 */
export async function saveProfilePosition(admin: SupabaseClient, workspaceId: string, profile: UnipileUserProfile): Promise<boolean> {
  const pos = currentPosition(profile);
  if (!pos || !profile.id) return false;
  const { error } = await admin.from("profile_positions").upsert(
    {
      workspace_id: workspaceId,
      provider_id: profile.id,
      title: pos.title,
      company_name: pos.companyName,
      company_linkedin_key: pos.companyLinkedinKey,
      company_linkedin_id: pos.companyLinkedinId,
      company_linkedin_url: pos.companyLinkedinUrl,
      past_companies: pos.pastCompanies,
      read_at: new Date().toISOString(),
    },
    { onConflict: "workspace_id,provider_id" },
  );
  if (error) throw new Error(`profile_positions upsert failed: ${error.message}`);
  return true;
}
