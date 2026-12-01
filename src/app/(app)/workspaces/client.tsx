"use client";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Check, Copy, Pencil, Plus, UserPlus, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Field, FormError } from "@/components/forms";
import { Section } from "@/components/shell/page";
import { ROLE_RANK, WORKSPACE_ROLES, type WorkspaceRole } from "@/lib/db/types";
import type { WorkspaceSummary } from "@/lib/auth/context";
import { renameWorkspace, switchWorkspace } from "@/lib/workspace/actions";
import { inviteMember, removeMember, revokeInvitation, updateMemberRole } from "./actions";
import { CreateWorkspaceDialog } from "./create-workspace-dialog";

export function InviteDialog({ myRole }: { myRole: WorkspaceRole }) {
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<WorkspaceRole>("member");
  const [companyRole, setCompanyRole] = useState<"member" | "admin" | "owner">("member");
  const [link, setLink] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const router = useRouter();
  return (
    <Dialog open={open} onOpenChange={(o) => { setOpen(o); if (!o) { setLink(null); setEmail(""); setError(null); } }}>
      <DialogTrigger asChild><Button size="sm"><UserPlus /> Invite</Button></DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Invite a teammate</DialogTitle>
          <DialogDescription>They&apos;ll join this workspace with the role you choose.</DialogDescription>
        </DialogHeader>
        {link ? (
          <div className="space-y-3">
            <p className="text-sm">Share this link with <b>{email}</b>. It expires in 7 days and only works for that email address.</p>
            <div className="flex gap-2"><Input readOnly value={link} className="font-mono text-xs" /><Button size="icon" variant="outline" onClick={() => { void navigator.clipboard.writeText(link); toast.success("Copied"); }} aria-label="Copy link"><Copy /></Button></div>
          </div>
        ) : (
          <form id="invite" className="grid gap-4" onSubmit={(e) => {
            e.preventDefault();
            start(async () => {
              const r = await inviteMember({ email, workspaceRole: role, companyRole });
              if (!r.ok) return setError(r.error);
              setLink(r.data.link);
              if (r.data.emailed) toast.success("Invitation email sent");
              router.refresh();
            });
          }}>
            <FormError message={error} />
            <Field label="Email"><Input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Workspace role">
                <Select value={role} onValueChange={(v) => setRole(v as WorkspaceRole)}>
                  <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>{WORKSPACE_ROLES.filter((r) => ROLE_RANK[r] <= ROLE_RANK[myRole]).map((r) => <SelectItem key={r} value={r} className="capitalize">{r}</SelectItem>)}</SelectContent>
                </Select>
              </Field>
              <Field label="Company role" hint="Admins access every workspace">
                <Select value={companyRole} onValueChange={(v) => setCompanyRole(v as typeof companyRole)}>
                  <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent><SelectItem value="member">Member</SelectItem><SelectItem value="admin">Admin</SelectItem><SelectItem value="owner">Owner</SelectItem></SelectContent>
                </Select>
              </Field>
            </div>
          </form>
        )}
        <DialogFooter>
          {link ? <Button onClick={() => setOpen(false)}>Done</Button> : <Button type="submit" form="invite" disabled={pending}>Create invitation</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function MemberRoleSelect({ userId, role, editable, myRole }: { userId: string; role: WorkspaceRole; editable: boolean; myRole: WorkspaceRole }) {
  const [pending, start] = useTransition();
  const router = useRouter();
  if (!editable) return <span className="text-xs text-muted-foreground capitalize">{role}</span>;
  return (
    <div className="flex items-center gap-1">
      <Select value={role} disabled={pending} onValueChange={(r) => start(async () => { const res = await updateMemberRole({ userId, role: r as WorkspaceRole }); if (!res.ok) toast.error(res.error); router.refresh(); })}>
        <SelectTrigger size="sm" className="w-28 capitalize"><SelectValue /></SelectTrigger>
        <SelectContent>{WORKSPACE_ROLES.filter((r) => ROLE_RANK[r] <= ROLE_RANK[myRole]).map((r) => <SelectItem key={r} value={r} className="capitalize">{r}</SelectItem>)}</SelectContent>
      </Select>
      <Button variant="ghost" size="icon-sm" aria-label="Remove member" disabled={pending} onClick={() => { if (confirm("Remove this member from the workspace?")) start(async () => { const r = await removeMember({ userId }); if (!r.ok) toast.error(r.error); router.refresh(); }); }}><X /></Button>
    </div>
  );
}

export function RevokeInviteButton({ id }: { id: string }) {
  const [pending, start] = useTransition();
  return <Button variant="ghost" size="xs" disabled={pending} onClick={() => start(async () => { const r = await revokeInvitation({ id }); if (!r.ok) toast.error(r.error); })}>Revoke</Button>;
}

export function RenameWorkspace({ id, name }: { id: string; name: string }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(name);
  const [pending, start] = useTransition();
  const router = useRouter();
  if (!editing) return <Button variant="ghost" size="sm" onClick={() => setEditing(true)}><Pencil /> Rename</Button>;
  return (
    <form className="flex gap-1" onSubmit={(e) => { e.preventDefault(); start(async () => { const r = await renameWorkspace({ workspaceId: id, name: value }); if (!r.ok) toast.error(r.error); setEditing(false); router.refresh(); }); }}>
      <Input value={value} onChange={(e) => setValue(e.target.value)} className="h-8 w-48" autoFocus />
      <Button size="icon-sm" disabled={pending} aria-label="Save"><Check /></Button>
    </form>
  );
}

export function WorkspaceList({ current, workspaces }: { current: string; workspaces: WorkspaceSummary[] }) {
  const router = useRouter();
  const [createOpen, setCreateOpen] = useState(false);
  const [, start] = useTransition();
  const companies = [...new Map(workspaces.map((w) => [w.company_id, w.company_name])).entries()];
  const adminCompanies = companies.filter(([id]) => workspaces.some((w) => w.company_id === id && (w.role === "owner" || w.role === "admin")));
  return (
    <Section title="Your workspaces" actions={adminCompanies.length > 0 && <Button size="sm" variant="outline" onClick={() => setCreateOpen(true)}><Plus /> New</Button>}>
      {companies.map(([cid, cname]) => (
        <div key={cid} className="border-b last:border-0">
          <p className="px-5 pt-3 pb-1 text-xs font-medium text-muted-foreground">{cname}</p>
          {workspaces.filter((w) => w.company_id === cid).map((w) => (
            <button key={w.id} onClick={() => start(async () => { await switchWorkspace({ workspaceId: w.id }); router.refresh(); })} className="flex w-full items-center gap-2 px-5 py-2 text-left text-sm hover:bg-muted/40">
              <span className="grid size-6 place-items-center rounded-md bg-muted text-[11px] font-semibold">{w.name.slice(0, 1).toUpperCase()}</span>
              <span className="flex-1 truncate">{w.name}</span>
              <span className="text-xs text-muted-foreground capitalize">{w.role}</span>
              {w.id === current && <Check className="size-3.5 text-brand" />}
            </button>
          ))}
        </div>
      ))}
      <CreateWorkspaceDialog open={createOpen} onOpenChange={setCreateOpen} companies={adminCompanies.map(([id, name]) => ({ id, name }))} />
    </Section>
  );
}
