"use client";
import { useMemo, useState, useTransition } from "react";
import { Forward, Loader2, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FormError } from "@/components/forms";
import type { HandoffTarget } from "@/lib/handoffs/shared";

const MAX_TARGETS = 5;

/**
 * Pick one or more FoxAim campaigns (any workspace of the company) to move
 * leads to, plus an optional note the new campaign's copy can use as
 * {{redirect_note}}. `onSubmit` returns an error message, or null when done.
 */
export function MoveToCampaignDialog({
  open,
  onOpenChange,
  targets,
  count,
  title,
  description,
  submitLabel,
  onSubmit,
  suggested,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  targets: HandoffTarget[];
  count: number;
  title: string;
  description: string;
  submitLabel: string;
  onSubmit: (targetIds: string[], note: string) => Promise<string | null>;
  /** Their campaign's suggested hand-off route (e.g. the client's campaign + Andy intro): one click sends them down it now. */
  suggested?: { names: string[]; onSend: () => Promise<string | null> } | null;
}) {
  const [chosen, setChosen] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const shown = targets.filter((t) => !q || t.name.toLowerCase().includes(q) || t.workspace.toLowerCase().includes(q));
    const byWs = new Map<string, HandoffTarget[]>();
    for (const t of shown) byWs.set(t.workspace, [...(byWs.get(t.workspace) ?? []), t]);
    return [...byWs];
  }, [targets, query]);

  const toggle = (id: string) => setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : c.length >= MAX_TARGETS ? c : [...c, id]));
  const close = (o: boolean) => {
    if (!o) {
      setChosen([]);
      setQuery("");
      setNote("");
      setError(null);
    }
    onOpenChange(o);
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-4">
          <FormError message={error} />
          {suggested && suggested.names.length > 0 && (
            <div className="flex items-center gap-3 rounded-md border border-brand/30 bg-brand/5 p-3 text-sm">
              <div className="min-w-0 flex-1">
                <p className="font-medium">Suggested hand-off</p>
                <p className="text-xs text-muted-foreground">{suggested.names.join(" + ")}. Added right away; they leave their current campaign.</p>
              </div>
              <Button
                size="sm"
                disabled={pending}
                onClick={() =>
                  start(async () => {
                    const err = await suggested.onSend();
                    if (err) return setError(err);
                    close(false);
                  })
                }
              >
                {pending ? <Loader2 className="animate-spin" /> : <Forward />} Hand off now
              </Button>
            </div>
          )}
          {targets.length === 0 ? (
            <p className="text-sm text-muted-foreground">No open campaigns to move to. You need to be a manager of the workspace the campaign is in.</p>
          ) : (
            <Field label={`Campaigns (${chosen.length} of up to ${MAX_TARGETS})`}>
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input className="pl-8" placeholder="Search campaigns or workspaces" value={query} onChange={(e) => setQuery(e.target.value)} />
              </div>
              <div className="max-h-64 space-y-3 overflow-y-auto rounded-md border p-2">
                {groups.length === 0 && <p className="px-1 text-sm text-muted-foreground">No campaigns match.</p>}
                {groups.map(([ws, list]) => (
                  <div key={ws} className="space-y-1">
                    <p className="px-1 text-xs font-medium text-muted-foreground">{ws}</p>
                    {list.map((t) => (
                      <label key={t.id} className="flex cursor-pointer items-center gap-2 rounded px-1 py-1 text-sm hover:bg-accent">
                        <Checkbox checked={chosen.includes(t.id)} disabled={!chosen.includes(t.id) && chosen.length >= MAX_TARGETS} onCheckedChange={() => toggle(t.id)} />
                        <span className="min-w-0 flex-1 truncate">{t.name}</span>
                        {t.status !== "active" && <span className="text-xs text-muted-foreground">{t.status}</span>}
                      </label>
                    ))}
                  </div>
                ))}
              </div>
            </Field>
          )}
          <Field label="Note for the new campaign (optional)" hint="Saved on the lead as {{redirect_note}}, so a campaign's first message can use it. For example: I think a different role may fit you better.">
            <Textarea rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
          </Field>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => close(false)}>Cancel</Button>
          <Button
            disabled={pending || chosen.length === 0}
            onClick={() =>
              start(async () => {
                const err = await onSubmit(chosen, note.trim());
                if (err) return setError(err);
                close(false);
              })
            }
          >
            {pending && <Loader2 className="animate-spin" />} {submitLabel.replace("{n}", String(count))}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
