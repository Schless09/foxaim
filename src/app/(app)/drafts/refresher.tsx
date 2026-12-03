"use client";
import { useEffect, useMemo } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";

/** Re-renders the Drafts page when drafts change (realtime, RLS-filtered). */
export function DraftsRefresher({ workspaceId }: { workspaceId: string }) {
  const router = useRouter();
  const supabase = useMemo(() => createClient(), []);
  useEffect(() => {
    const ch = supabase
      .channel(`drafts-${workspaceId}-${crypto.randomUUID()}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "ai_drafts", filter: `workspace_id=eq.${workspaceId}` }, () => router.refresh())
      .subscribe();
    return () => {
      supabase.removeChannel(ch);
    };
  }, [supabase, workspaceId, router]);
  return null;
}
