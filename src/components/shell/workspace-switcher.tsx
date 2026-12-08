"use client";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { Check, ChevronsUpDown, Plus } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { WorkspaceSummary } from "@/lib/auth/context";
import { switchWorkspace } from "@/lib/workspace/actions";
import { CreateWorkspaceDialog } from "@/app/(app)/workspaces/create-workspace-dialog";

export function WorkspaceSwitcher({ current, workspaces, collapsed }: { current: WorkspaceSummary; workspaces: WorkspaceSummary[]; collapsed: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [createOpen, setCreateOpen] = useState(false);
  const companies = [...new Map(workspaces.map((w) => [w.company_id, w.company_name])).entries()];
  const adminCompanies = companies.filter(([id]) => workspaces.some((w) => w.company_id === id && (w.role === "owner" || w.role === "admin")));

  const choose = (id: string) =>
    start(async () => {
      if (id === current.id) return;
      const r = await switchWorkspace({ workspaceId: id });
      if (!r.ok) toast.error(r.error);
      router.refresh();
    });

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          className={cn(
            "flex w-full items-center gap-2 rounded-lg border bg-background px-2 py-1.5 text-left shadow-xs transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none",
            collapsed && "justify-center px-0",
            pending && "opacity-60",
          )}
        >
          <WorkspaceLogo workspace={current} className="size-6 rounded-md bg-primary text-[11px] text-primary-foreground" />
          {!collapsed && (
            <>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-medium leading-tight">{current.name}</span>
                <span className="block truncate text-[11px] leading-tight text-muted-foreground">{current.company_name}</span>
              </span>
              <ChevronsUpDown className="size-3.5 text-muted-foreground" />
            </>
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-64">
          {companies.map(([companyId, companyName]) => (
            <DropdownMenuGroup key={companyId}>
              <DropdownMenuLabel className="text-xs text-muted-foreground">{companyName}</DropdownMenuLabel>
              {workspaces.filter((w) => w.company_id === companyId).map((w) => (
                <DropdownMenuItem key={w.id} onSelect={() => choose(w.id)}>
                  <WorkspaceLogo workspace={w} className="size-5 rounded bg-muted text-[10px]" />
                  <span className="flex-1 truncate">{w.name}</span>
                  <span className="text-[10px] text-muted-foreground capitalize">{w.role}</span>
                  {w.id === current.id && <Check className="size-3.5" />}
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          ))}
          {adminCompanies.length > 0 && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => setCreateOpen(true)}><Plus className="size-4" /> New workspace</DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <CreateWorkspaceDialog open={createOpen} onOpenChange={setCreateOpen} companies={adminCompanies.map(([id, name]) => ({ id, name }))} />
    </>
  );
}

/** The workspace's logo, over its initial (shown while loading, or when there is no logo). */
function WorkspaceLogo({ workspace, className }: { workspace: WorkspaceSummary; className: string }) {
  const [state, setState] = useState<"loading" | "loaded" | "failed">("loading");
  const img = useRef<HTMLImageElement>(null);
  // A cached logo can finish before hydration, when onLoad/onError aren't attached yet.
  useEffect(() => {
    const el = img.current;
    if (el?.complete) setState(el.naturalWidth > 0 ? "loaded" : "failed");
  }, []);
  const src = `/api/workspaces/${workspace.id}/logo?v=${encodeURIComponent(workspace.logo_version ?? "0")}`;
  return (
    <span className={cn("relative grid shrink-0 place-items-center overflow-hidden font-semibold", className)}>
      {workspace.name.slice(0, 1).toUpperCase()}
      {state !== "failed" && (
        // eslint-disable-next-line @next/next/no-img-element -- small, per-user, already cached by the route
        <img ref={img} src={src} alt="" onLoad={() => setState("loaded")} onError={() => setState("failed")} className={cn("absolute inset-0 size-full bg-background object-contain", state !== "loaded" && "opacity-0")} />
      )}
    </span>
  );
}
