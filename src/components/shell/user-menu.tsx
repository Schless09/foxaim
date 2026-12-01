"use client";
import { LogOut, Settings, UserRound } from "lucide-react";
import Link from "next/link";
import { cn } from "@/lib/utils";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { PersonAvatar } from "@/components/person-avatar";

export function UserMenu({ user, collapsed }: { user: { email: string; name: string | null }; collapsed: boolean }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger className={cn("flex min-w-0 flex-1 items-center gap-2 rounded-md p-1 text-left hover:bg-sidebar-accent focus-visible:outline-none", collapsed && "flex-none")}>
        <PersonAvatar name={user.name ?? user.email} className="size-7" />
        {!collapsed && (
          <span className="min-w-0">
            <span className="block truncate text-[13px] font-medium leading-tight">{user.name ?? "Account"}</span>
            <span className="block truncate text-[11px] leading-tight text-muted-foreground">{user.email}</span>
          </span>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="w-56">
        <DropdownMenuLabel className="truncate text-xs font-normal text-muted-foreground">{user.email}</DropdownMenuLabel>
        <DropdownMenuItem asChild><Link href="/settings"><Settings className="size-4" /> Settings</Link></DropdownMenuItem>
        <DropdownMenuItem asChild><Link href="/workspaces"><UserRound className="size-4" /> Team & workspaces</Link></DropdownMenuItem>
        <DropdownMenuSeparator />
        <form action="/auth/signout" method="post">
          <DropdownMenuItem asChild>
            <button type="submit" className="w-full"><LogOut className="size-4" /> Sign out</button>
          </DropdownMenuItem>
        </form>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
