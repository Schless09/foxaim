"use client";
import { useState, useTransition } from "react";
import { formatDistanceToNowStrict } from "date-fns";
import { Check, Copy, Link2, Share2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Field, FormError } from "@/components/forms";
import { createAccountConnectLink, revokeAccountConnectLink } from "./actions";

export type ShareLinkView = {
  id: string;
  label: string | null;
  state: "active" | "expired" | "revoked" | "used_up";
  uses: number;
  max_uses: number | null;
  expires_at: string;
  created_at: string;
  last_used_at: string | null;
};

const STATE_LABEL: Record<ShareLinkView["state"], string> = { active: "Active", expired: "Expired", revoked: "Turned off", used_up: "Used" };
const ago = (d: string) => formatDistanceToNowStrict(new Date(d), { addSuffix: true });

export function ShareConnectLinkButton({ variant = "outline" }: { variant?: "default" | "outline" }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant={variant} onClick={() => setOpen(true)}>
        <Share2 />
        Share connect link
      </Button>
      {open && <ShareDialog onClose={() => setOpen(false)} />}
    </>
  );
}

function ShareDialog({ onClose }: { onClose: () => void }) {
  const [label, setLabel] = useState("");
  const [days, setDays] = useState<"1" | "7" | "30">("7");
  const [singleUse, setSingleUse] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [pending, start] = useTransition();

  const copy = async () => {
    if (!url) return;
    await navigator.clipboard.writeText(url);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Share a connect link</DialogTitle>
          <DialogDescription>
            Send this link to someone so they can connect their LinkedIn account to this workspace. They don&apos;t need an account and get no access to the
            workspace. Their page shows your workspace&apos;s name and logo.
          </DialogDescription>
        </DialogHeader>
        {url ? (
          <div className="grid gap-3">
            <div className="flex gap-2">
              <Input readOnly value={url} onFocus={(e) => e.currentTarget.select()} className="font-mono text-xs" />
              <Button type="button" variant="outline" onClick={copy}>{copied ? <Check /> : <Copy />}{copied ? "Copied" : "Copy"}</Button>
            </div>
            <p className="text-xs text-muted-foreground">
              Anyone with this link can connect a LinkedIn account here{singleUse ? " (once)" : ""}, until it expires {days === "1" ? "in 1 day" : `in ${days} days`}. You can turn it off below
              at any time. It&apos;s only shown now.
            </p>
            <DialogFooter><Button onClick={onClose}>Done</Button></DialogFooter>
          </div>
        ) : (
          <form
            className="grid gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              setError(null);
              start(async () => {
                const r = await createAccountConnectLink({ label: label.trim() || undefined, expiresInDays: Number(days) as 1 | 7 | 30, singleUse });
                if (!r.ok) return void setError(r.error);
                setUrl(r.data.url);
              });
            }}
          >
            <Field label="Who is it for? (optional)" htmlFor="link-label" hint="Only you and your team see this.">
              <Input id="link-label" value={label} maxLength={80} placeholder="e.g. Jane, new sourcer" onChange={(e) => setLabel(e.target.value)} />
            </Field>
            <Field label="Expires">
              <Select value={days} onValueChange={(v) => setDays(v as "1" | "7" | "30")}>
                <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="1">In 1 day</SelectItem>
                  <SelectItem value="7">In 7 days</SelectItem>
                  <SelectItem value="30">In 30 days</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            <label className="flex items-center justify-between gap-4 rounded-lg border p-3">
              <span className="grid gap-0.5">
                <span className="text-sm font-medium">Single use</span>
                <span className="text-xs text-muted-foreground">Stops working after one account connects.</span>
              </span>
              <Switch checked={singleUse} onCheckedChange={setSingleUse} />
            </label>
            <FormError message={error} />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
              <Button type="submit" disabled={pending}><Link2 />{pending ? "Creating…" : "Create link"}</Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function ShareLinkList({ links }: { links: ShareLinkView[] }) {
  const [pending, start] = useTransition();
  if (links.length === 0) return null;
  return (
    <div className="mt-6 rounded-xl border bg-card">
      <div className="border-b px-4 py-3">
        <h3 className="text-sm font-medium">Share links</h3>
        <p className="text-xs text-muted-foreground">Links that let someone connect their LinkedIn account here without joining the workspace.</p>
      </div>
      <ul className="divide-y">
        {links.map((l) => (
          <li key={l.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="grid gap-0.5">
              <div className="flex items-center gap-2">
                <span className="text-sm font-medium">{l.label ?? "Untitled link"}</span>
                <Badge variant={l.state === "active" ? "secondary" : "outline"}>{STATE_LABEL[l.state]}</Badge>
              </div>
              <span className="text-xs text-muted-foreground">
                Created {ago(l.created_at)} · {l.max_uses === 1 ? "single use" : "multi use"} · {l.uses} connected
                {l.state === "active" && ` · expires ${ago(l.expires_at)}`}
              </span>
            </div>
            {l.state === "active" && (
              <Button
                size="sm"
                variant="outline"
                disabled={pending}
                onClick={() =>
                  start(async () => {
                    const r = await revokeAccountConnectLink({ linkId: l.id });
                    if (!r.ok) return void toast.error(r.error);
                    toast.success("Link turned off");
                  })
                }
              >
                Turn off
              </Button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
