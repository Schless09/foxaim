"use client";
import { createBrowserClient } from "@supabase/ssr";

/** Browser client (anon key + user session). Used for Realtime subscriptions. */
export function createClient() {
  return createBrowserClient(process.env.FOXAIM_SUPABASE_URL!, process.env.FOXAIM_SUPABASE_PUBLISHABLE_KEY!);
}
