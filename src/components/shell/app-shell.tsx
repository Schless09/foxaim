"use client";
import Link from "next/link";
import { ResizeHandle, useResizableWidth } from "@/components/resize-handle";
import { usePathname } from "next/navigation";
import { useState } from "react";
import {
  Building2, FileText, Forward, Inbox, LayoutDashboard, Menu, Network, Octagon, PanelLeftClose, PanelLeftOpen, Send, Settings, Sparkles, TrendingDown, UserRoundCheck, UserRoundSearch, Users, FlaskConical,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Logo } from "@/components/brand/logo";
import type { WorkspaceSummary } from "@/lib/auth/context";
import { WorkspaceSwitcher } from "./workspace-switcher";
import { UserMenu } from "./user-menu";
import { NotificationsBell } from "./notifications";

const NAV = [
  { href: "/dashboard", label: "Dashboard", icon: LayoutDashboard },
  { href: "/campaigns", label: "Campaigns", icon: Send },
  { href: "/prospects", label: "Prospects", icon: Users },
  { href: "/network", label: "Network", icon: Network },
  { href: "/layoffs", label: "Layoffs", icon: TrendingDown },
  { href: "/unibox", label: "Unibox", icon: Inbox, badge: "inbox" as const },
  { href: "/drafts", label: "Drafts", icon: Sparkles, badge: "drafts" as const },
  { href: "/handoffs", label: "Hand-offs", icon: Forward, badge: "handoffs" as const },
  { href: "/candidates", label: "MPC'able Candidates", icon: UserRoundSearch, badge: "interviews" as const, mpcOnly: true },
  { href: "/accounts", label: "Accounts", icon: UserRoundCheck },
  { href: "/templates", label: "Templates", icon: FileText },
  { href: "/workspaces", label: "Workspaces", icon: Building2 },
  { href: "/settings", label: "Settings", icon: Settings },
];

type Props = {
  children: React.ReactNode;
  workspace: WorkspaceSummary;
  workspaces: WorkspaceSummary[];
  user: { id: string; email: string; name: string | null };
  testMode: boolean;
  emergencyStop: boolean;
  unreadNotifications: number;
  unreadInbox: number;
  pendingDrafts: number;
  pendingHandoffs: number;
  /** MpcBrain on for this workspace; with the count of interviews waiting for a yes/no. */
  mpcEnabled: boolean;
  pendingInterviews: number;
  defaultCollapsed: boolean;
};

export function AppShell(p: Props) {
  const [collapsed, setCollapsed] = useState(p.defaultCollapsed);
  const [mobileOpen, setMobileOpen] = useState(false);
  const sidebarResize = useResizableWidth("sidebar", { initial: 240, min: 200, max: 360 });
  const toggle = () => {
    const next = !collapsed;
    setCollapsed(next);
    document.cookie = `fa_sidebar=${next ? "collapsed" : "open"}; path=/; max-age=31536000; samesite=lax`;
  };

  return (
    <div className="flex h-svh overflow-hidden">
      <aside
        className={cn("relative hidden shrink-0 flex-col border-r bg-sidebar md:flex", !sidebarResize.dragging && "transition-[width] duration-200")}
        style={{ width: collapsed ? 60 : sidebarResize.width }}
      >
        <SidebarContent {...p} collapsed={collapsed} onToggle={toggle} />
        {!collapsed && <ResizeHandle side="right" resize={sidebarResize} label="Resize sidebar" />}
      </aside>
      <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
        <SheetContent side="left" className="w-64 bg-sidebar p-0">
          <SheetTitle className="sr-only">Navigation</SheetTitle>
          <SidebarContent {...p} collapsed={false} onNavigate={() => setMobileOpen(false)} />
        </SheetContent>
      </Sheet>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-12 items-center gap-2 border-b px-3 md:hidden">
          <Button variant="ghost" size="icon-sm" onClick={() => setMobileOpen(true)} aria-label="Open navigation"><Menu /></Button>
          <Logo />
          <span className="ml-auto truncate text-xs text-muted-foreground">{p.workspace.name}</span>
        </header>
        {p.emergencyStop && (
          <div className="flex items-center gap-2 border-b border-destructive/20 bg-destructive/10 px-4 py-2 text-sm text-destructive">
            <Octagon className="size-4" /> Emergency stop is active. No LinkedIn actions will be sent in this workspace.
            <Link href="/settings" className="ml-auto font-medium underline-offset-4 hover:underline">Manage</Link>
          </div>
        )}
        {!p.emergencyStop && p.testMode && (
          <div className="flex items-center gap-2 border-b border-warning/30 bg-warning/10 px-4 py-1.5 text-xs">
            <FlaskConical className="size-3.5" /> Test mode: campaign actions are simulated and nothing is sent to LinkedIn.
            <Link href="/settings" className="ml-auto font-medium underline-offset-4 hover:underline">Go live</Link>
          </div>
        )}
        <main className="min-h-0 flex-1 overflow-y-auto">{p.children}</main>
      </div>
    </div>
  );
}

function SidebarContent(p: Props & { collapsed: boolean; onToggle?: () => void; onNavigate?: () => void }) {
  const pathname = usePathname();
  return (
    <div className="flex h-full flex-col">
      <div className={cn("flex h-12 items-center gap-2 px-3", p.collapsed && "justify-center px-0")}>
        {!p.collapsed && <Logo className="text-[15px]" />}
        {p.onToggle && (
          <Button variant="ghost" size="icon-sm" className={cn("text-muted-foreground", !p.collapsed && "ml-auto")} onClick={p.onToggle} aria-label={p.collapsed ? "Expand sidebar" : "Collapse sidebar"}>
            {p.collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
          </Button>
        )}
      </div>
      <div className={cn("px-2 pb-2", p.collapsed && "px-1.5")}>
        <WorkspaceSwitcher current={p.workspace} workspaces={p.workspaces} collapsed={p.collapsed} />
      </div>
      <nav className={cn("flex-1 space-y-0.5 overflow-y-auto px-2 py-2", p.collapsed && "px-1.5")}>
        {NAV.filter((item) => !("mpcOnly" in item) || p.mpcEnabled).map((item) => {
          const active = pathname === item.href || pathname.startsWith(`${item.href}/`);
          const count = item.badge === "inbox" ? p.unreadInbox : item.badge === "drafts" ? p.pendingDrafts : item.badge === "handoffs" ? p.pendingHandoffs : item.badge === "interviews" ? p.pendingInterviews : 0;
          const badge = count > 0 ? count : null;
          const link = (
            <Link
              key={item.href}
              href={item.href}
              onClick={p.onNavigate}
              className={cn(
                "group relative flex h-8 items-center gap-2.5 rounded-md px-2 text-[13px] font-medium text-sidebar-foreground/70 transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground",
                active && "bg-sidebar-accent text-sidebar-foreground",
                p.collapsed && "justify-center px-0",
              )}
            >
              <item.icon className={cn("size-4 shrink-0", active && "text-brand")} />
              {!p.collapsed && <span className="truncate">{item.label}</span>}
              {badge !== null && (
                <span className={cn("ml-auto rounded-full bg-brand px-1.5 text-[10px] leading-4 font-semibold text-brand-foreground", p.collapsed && "absolute top-0.5 right-0.5 ml-0")}>
                  {badge > 99 ? "99+" : badge}
                </span>
              )}
            </Link>
          );
          return p.collapsed ? (
            <Tooltip key={item.href}>
              <TooltipTrigger asChild>{link}</TooltipTrigger>
              <TooltipContent side="right">{item.label}</TooltipContent>
            </Tooltip>
          ) : link;
        })}
      </nav>
      <div className={cn("flex items-center gap-1 border-t p-2", p.collapsed && "flex-col")}>
        <UserMenu user={p.user} collapsed={p.collapsed} />
        <NotificationsBell userId={p.user.id} workspaceId={p.workspace.id} initialUnread={p.unreadNotifications} />
      </div>
    </div>
  );
}
