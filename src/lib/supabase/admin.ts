import "server-only";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { env } from "@/lib/env";

/**
 * Service-role client. BYPASSES RLS. Only use in server code after the caller's
 * authorization has been verified, or in trusted background workers / webhooks
 * that derive tenant ownership from database records (never from user input).
 */
let admin: SupabaseClient | null = null;

export function createAdminClient(): SupabaseClient {
  if (!admin) {
    const e = env();
    admin = createClient(e.NEXT_PUBLIC_SUPABASE_URL, e.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return admin;
}
