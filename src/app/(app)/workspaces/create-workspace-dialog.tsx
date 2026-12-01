"use client";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Field, FormError } from "@/components/forms";
import { createWorkspace } from "@/lib/workspace/actions";

export function CreateWorkspaceDialog({ open, onOpenChange, companies }: { open: boolean; onOpenChange: (o: boolean) => void; companies: { id: string; name: string }[] }) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [companyId, setCompanyId] = useState(companies[0]?.id ?? "");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>New workspace</DialogTitle>
          <DialogDescription>Workspaces keep accounts, campaigns and inboxes separate, e.g. per client.</DialogDescription>
        </DialogHeader>
        <form
          id="create-ws"
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            start(async () => {
              const r = await createWorkspace({ companyId: companyId || companies[0]?.id, name });
              if (!r.ok) return setError(r.error);
              onOpenChange(false);
              setName("");
              router.push("/dashboard");
              router.refresh();
            });
          }}
        >
          <FormError message={error} />
          {companies.length > 1 && (
            <Field label="Company">
              <Select value={companyId} onValueChange={setCompanyId}>
                <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>{companies.map((c) => <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}</SelectContent>
              </Select>
            </Field>
          )}
          <Field label="Name" htmlFor="ws-name"><Input id="ws-name" autoFocus required value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Client: Northwind" /></Field>
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button type="submit" form="create-ws" disabled={pending || !name.trim()}>Create</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
