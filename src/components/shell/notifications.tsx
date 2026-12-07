"use client";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Bell, CheckCheck, Handshake, MessageSquare, TriangleAlert, Flag, Unplug } from "lucide-react";
import { formatDistanceToNowStrict } from "date-fns";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { createClient } from "@/lib/supabase/client";
import { markNotificationsRead } from "@/lib/workspace/actions";
import type { Notification } from "@/lib/db/types";

const ICONS: Record<string, React.ComponentType<{ className?: string }>> = {
  new_connection: Handshake,
  message_received: MessageSquare,
  campaign_completed: Flag,
  campaign_error: TriangleAlert,
  account_disconnected: Unplug,
  auth_issue: Unplug,
  limit_reached: TriangleAlert,
};

export function NotificationsBell({ userId, workspaceId, initialUnread }: { userId: string; workspaceId: string; initialUnread: number }) {
  const supabase = useMemo(() => createClient(), []);
  const [items, setItems] = useState<Notification[]>([]);
  const [unread, setUnread] = useState(initialUnread);
  const [open, setOpen] = useState(false);

  const load = useCallback(async () => {
    const { data } = await supabase.from("notifications").select("*").eq("workspace_id", workspaceId).eq("user_id", userId).order("created_at", { ascending: false }).limit(30);
    setItems((data ?? []) as Notification[]);
    setUnread((data ?? []).filter((n) => !n.read_at).length);
  }, [supabase, userId, workspaceId]);

  useEffect(() => {
    const ch = supabase
      .channel(`notif-${userId}-${workspaceId}-${crypto.randomUUID()}`)
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "notifications", filter: `user_id=eq.${userId}` }, (payload) => {
        const n = payload.new as Notification;
        if (n.workspace_id !== workspaceId) return;
        setItems((prev) => [n, ...prev].slice(0, 30));
        setUnread((u) => u + 1);
      })
      .subscribe();
    return () => {
      supabase.removeChannel(ch);
    };
  }, [supabase, userId, workspaceId]);

  const markAll = async () => {
    setItems((prev) => prev.map((n) => ({ ...n, read_at: n.read_at ?? new Date().toISOString() })));
    setUnread(0);
    await markNotificationsRead({});
  };

  return (
    <Popover open={open} onOpenChange={(o) => { setOpen(o); if (o) void load(); }}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="icon-sm" className="relative text-muted-foreground" aria-label={`Notifications${unread ? ` (${unread} unread)` : ""}`}>
          <Bell />
          {unread > 0 && <span className="absolute top-0.5 right-0.5 grid min-w-3.5 place-items-center rounded-full bg-brand px-0.5 text-[9px] leading-3.5 font-bold text-brand-foreground">{unread > 9 ? "9+" : unread}</span>}
        </Button>
      </PopoverTrigger>
      <PopoverContent side="right" align="end" className="w-96 p-0">
        <div className="flex items-center justify-between border-b px-4 py-2.5">
          <span className="text-sm font-medium">Notifications</span>
          <Button variant="ghost" size="xs" onClick={markAll} disabled={unread === 0}><CheckCheck /> Mark all read</Button>
        </div>
        <div className="max-h-[420px] overflow-y-auto">
          {items.length === 0 ? (
            <p className="px-4 py-10 text-center text-sm text-muted-foreground">You&apos;re all caught up.</p>
          ) : (
            items.map((n) => {
              const Icon = ICONS[n.kind] ?? Bell;
              const body = (
                <div className={cn("flex gap-3 border-b px-4 py-3 last:border-0 hover:bg-muted/50", !n.read_at && "bg-brand/[0.04]")}>
                  <div className={cn("mt-0.5 grid size-7 shrink-0 place-items-center rounded-full bg-muted", n.kind === "new_connection" && "bg-brand/10 text-brand")}><Icon className="size-3.5" /></div>
                  <div className="min-w-0 flex-1">
                    <p className="text-[13px] leading-snug font-medium">{n.title}</p>
                    {n.body && <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{n.body}</p>}
                    <p className="mt-1 text-[11px] text-muted-foreground">{formatDistanceToNowStrict(new Date(n.created_at), { addSuffix: true })}</p>
                  </div>
                  {!n.read_at && <span className="mt-2 size-1.5 rounded-full bg-brand" />}
                </div>
              );
              return n.link ? (
                <Link key={n.id} href={n.link} onClick={() => { setOpen(false); if (!n.read_at) { setUnread((u) => Math.max(0, u - 1)); void markNotificationsRead({ ids: [n.id] }); } }}>{body}</Link>
              ) : <div key={n.id}>{body}</div>;
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
