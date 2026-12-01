"use client";
import { useMemo, useState, useTransition } from "react";
import { formatDistanceToNowStrict } from "date-fns";
import { Copy, FileText, Folder, FolderPlus, MoreHorizontal, Plus, Search, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/shell/page";
import type { Template } from "@/lib/db/types";
import { createFolder, deleteFolder, deleteTemplate, duplicateTemplate } from "./actions";
import { TemplateEditor } from "./editor";

export const KIND_LABEL: Record<Template["kind"], string> = { connection_request: "Connection request", message: "Message", inmail: "InMail", general: "General" };

export function TemplateLibrary({ templates, folders, customFields, canEdit }: { templates: Template[]; folders: { id: string; name: string }[]; customFields: string[]; canEdit: boolean }) {
  const [folder, setFolder] = useState<string | "all">("all");
  const [q, setQ] = useState("");
  const [editing, setEditing] = useState<Template | "new" | null>(null);
  const [newFolder, setNewFolder] = useState<string | null>(null);
  const [, start] = useTransition();

  const visible = useMemo(
    () =>
      templates.filter(
        (t) =>
          (folder === "all" || t.folder_id === folder) &&
          (!q || `${t.name} ${t.description ?? ""} ${t.body} ${t.tags.join(" ")}`.toLowerCase().includes(q.toLowerCase())),
      ),
    [templates, folder, q],
  );

  return (
    <div className="grid gap-6 md:grid-cols-[200px_1fr]">
      <aside className="space-y-1">
        <button onClick={() => setFolder("all")} className={cn("flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-muted", folder === "all" && "bg-muted font-medium")}>
          <FileText className="size-4 text-muted-foreground" /> All templates <span className="ml-auto text-xs text-muted-foreground">{templates.length}</span>
        </button>
        {folders.map((f) => (
          <div key={f.id} className={cn("group flex items-center rounded-md hover:bg-muted", folder === f.id && "bg-muted")}>
            <button onClick={() => setFolder(f.id)} className={cn("flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-sm", folder === f.id && "font-medium")}>
              <Folder className="size-4 text-muted-foreground" /><span className="truncate">{f.name}</span>
              <span className="ml-auto text-xs text-muted-foreground">{templates.filter((t) => t.folder_id === f.id).length}</span>
            </button>
            {canEdit && (
              <button
                aria-label={`Delete folder ${f.name}`}
                className="mr-1 hidden rounded p-1 text-muted-foreground hover:text-destructive group-hover:block"
                onClick={() => start(async () => { const r = await deleteFolder({ id: f.id }); if (!r.ok) toast.error(r.error); else if (folder === f.id) setFolder("all"); })}
              >
                <Trash2 className="size-3.5" />
              </button>
            )}
          </div>
        ))}
        {canEdit && (newFolder === null ? (
          <button onClick={() => setNewFolder("")} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm text-muted-foreground hover:bg-muted hover:text-foreground"><FolderPlus className="size-4" /> New folder</button>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              start(async () => { const r = await createFolder({ name: newFolder }); if (!r.ok) toast.error(r.error); setNewFolder(null); });
            }}
          >
            <Input autoFocus value={newFolder} onChange={(e) => setNewFolder(e.target.value)} onBlur={() => !newFolder && setNewFolder(null)} placeholder="Folder name" className="h-8" />
          </form>
        ))}
      </aside>

      <div className="space-y-4">
        <div className="flex gap-2">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search templates" className="pl-8" />
          </div>
          {canEdit && <Button onClick={() => setEditing("new")}><Plus /> New template</Button>}
        </div>
        {visible.length === 0 ? (
          <EmptyState icon={FileText} title={templates.length ? "No templates match" : "No templates yet"} description="Write once, personalize per prospect with {{variables}} and {SPIN}…{ENDSPIN} blocks." action={canEdit && !templates.length && <Button onClick={() => setEditing("new")}><Plus /> Create template</Button>} />
        ) : (
          <div className="divide-y rounded-xl border bg-card">
            {visible.map((t) => (
              <div key={t.id} className="group flex items-start gap-4 px-4 py-3.5 hover:bg-muted/30">
                <button className="min-w-0 flex-1 text-left" onClick={() => setEditing(t)}>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{t.name}</span>
                    <Badge variant="secondary" className="font-normal">{KIND_LABEL[t.kind]}</Badge>
                    {t.variations.length > 0 && <Badge variant="outline" className="font-normal">{t.variations.length + 1} variations</Badge>}
                    {t.tags.map((tag) => <Badge key={tag} variant="outline" className="font-normal text-muted-foreground">#{tag}</Badge>)}
                  </div>
                  {t.description && <p className="mt-0.5 text-xs text-muted-foreground">{t.description}</p>}
                  <p className="mt-1 line-clamp-2 font-mono text-xs text-muted-foreground">{t.body}</p>
                </button>
                <span className="hidden shrink-0 text-xs text-muted-foreground sm:block">{formatDistanceToNowStrict(new Date(t.updated_at), { addSuffix: true })}</span>
                {canEdit && (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" aria-label="Template actions"><MoreHorizontal /></Button></DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onSelect={() => start(async () => { const r = await duplicateTemplate({ id: t.id }); if (r.ok) toast.success("Duplicated"); else toast.error(r.error); })}><Copy className="size-4" /> Duplicate</DropdownMenuItem>
                      <DropdownMenuItem variant="destructive" onSelect={() => start(async () => { const r = await deleteTemplate({ id: t.id }); if (r.ok) toast.success("Deleted"); else toast.error(r.error); })}><Trash2 className="size-4" /> Delete</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
      {editing && (
        <TemplateEditor
          template={editing === "new" ? null : editing}
          defaultFolder={folder === "all" ? null : folder}
          folders={folders}
          customFields={customFields}
          readOnly={!canEdit}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}
