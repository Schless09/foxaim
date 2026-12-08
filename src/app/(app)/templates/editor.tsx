"use client";
import { useState, useTransition } from "react";
import { Plus, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Field, FormError } from "@/components/forms";
import { SpintaxEditor } from "@/components/spintax-editor";
import type { Template } from "@/lib/db/types";
import { saveTemplate } from "./actions";

const KINDS: [Template["kind"], string][] = [["connection_request", "Connection request"], ["message", "Message"], ["inmail", "InMail"], ["general", "General"]];

export function TemplateEditor({ template, defaultFolder, folders, customFields, readOnly, onClose }: { template: Template | null; defaultFolder: string | null; folders: { id: string; name: string }[]; customFields: string[]; readOnly: boolean; onClose: () => void }) {
  const [v, setV] = useState({
    name: template?.name ?? "",
    description: template?.description ?? "",
    kind: template?.kind ?? ("message" as Template["kind"]),
    subject: template?.subject ?? "",
    body: template?.body ?? "",
    variations: template?.variations ?? [],
    tags: (template?.tags ?? []).join(", "),
    folder_id: template?.folder_id ?? defaultFolder,
    reply_use: template?.reply_use ?? null,
  });
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const save = () =>
    start(async () => {
      const r = await saveTemplate({
        id: template?.id,
        name: v.name,
        description: v.description || null,
        kind: v.kind,
        subject: v.kind === "inmail" ? v.subject || null : null,
        body: v.body,
        variations: v.variations,
        tags: v.tags.split(",").map((t) => t.trim()).filter(Boolean),
        folder_id: v.folder_id,
        reply_use: v.reply_use,
      });
      if (!r.ok) return setError(r.error);
      toast.success("Template saved");
      onClose();
    });

  return (
    <Sheet open onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-2xl">
        <SheetHeader>
          <SheetTitle>{template ? "Edit template" : "New template"}</SheetTitle>
          <SheetDescription>Use {"{SPIN}A|B{ENDSPIN}"} for variations and {"{{first_name}}"} for personalization.</SheetDescription>
        </SheetHeader>
        <fieldset disabled={readOnly} className="grid gap-4 px-4">
          <FormError message={error} />
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name"><Input value={v.name} onChange={(e) => setV({ ...v, name: e.target.value })} /></Field>
            <Field label="Type">
              <Select value={v.kind} onValueChange={(k) => setV({ ...v, kind: k as Template["kind"] })}>
                <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>{KINDS.map(([k, l]) => <SelectItem key={k} value={k}>{l}</SelectItem>)}</SelectContent>
              </Select>
            </Field>
            <Field label="Folder">
              <Select value={v.folder_id ?? "none"} onValueChange={(f) => setV({ ...v, folder_id: f === "none" ? null : f })}>
                <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">No folder</SelectItem>
                  {folders.map((f) => <SelectItem key={f.id} value={f.id}>{f.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </Field>
            <Field label="Use in replies" hint="Quick replies show in the Unibox and Slack">
              <Select value={v.reply_use ?? "none"} onValueChange={(u) => setV({ ...v, reply_use: u === "none" ? null : (u as "reply" | "soft_reject") })}>
                <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">Not a reply</SelectItem>
                  <SelectItem value="reply">Quick reply</SelectItem>
                  <SelectItem value="soft_reject">Soft reject</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            <Field label="Tags" hint="Comma separated"><Input value={v.tags} onChange={(e) => setV({ ...v, tags: e.target.value })} placeholder="saas, founders" /></Field>
          </div>
          <Field label="Description"><Input value={v.description} onChange={(e) => setV({ ...v, description: e.target.value })} placeholder="When to use this template" /></Field>
          {v.kind === "inmail" && <Field label="Subject"><Input value={v.subject} onChange={(e) => setV({ ...v, subject: e.target.value })} /></Field>}
          <Field label="Message">
            <SpintaxEditor value={v.body} onChange={(body) => setV({ ...v, body })} customFields={customFields} maxLength={v.kind === "connection_request" ? 300 : undefined} rows={7} />
          </Field>
          {v.variations.map((variation, i) => (
            <Field key={i} label={<span className="flex w-full items-center justify-between">Variation {i + 2}<Button type="button" variant="ghost" size="icon-xs" onClick={() => setV({ ...v, variations: v.variations.filter((_, j) => j !== i) })} aria-label="Remove variation"><X /></Button></span>}>
              <SpintaxEditor value={variation} onChange={(t) => setV({ ...v, variations: v.variations.map((x, j) => (j === i ? t : x)) })} customFields={customFields} rows={5} maxLength={v.kind === "connection_request" ? 300 : undefined} />
            </Field>
          ))}
          {v.variations.length < 10 && (
            <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={() => setV({ ...v, variations: [...v.variations, ""] })}><Plus /> Add variation</Button>
          )}
          <p className="text-xs text-muted-foreground">When a template with variations is inserted into a campaign step, choose which variation to use. Each prospect still gets one fixed message per step, generated once and stored before sending.</p>
        </fieldset>
        {!readOnly && (
          <SheetFooter className="flex-row justify-end">
            <Button variant="outline" onClick={onClose}>Cancel</Button>
            <Button onClick={save} disabled={pending || !v.name.trim()}>Save template</Button>
          </SheetFooter>
        )}
      </SheetContent>
    </Sheet>
  );
}
