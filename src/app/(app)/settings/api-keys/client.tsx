"use client";
import { useRouter } from "next/navigation";
import { useMemo, useState, useTransition } from "react";
import { formatDistanceToNowStrict, format } from "date-fns";
import { Check, Copy, KeyRound, Plus, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { EmptyState, Section } from "@/components/shell/page";
import { Field, FormError } from "@/components/forms";
import { Pill } from "@/components/status";
import { setupSnippets } from "@/lib/api/setup-snippets";
import type { ApiKeyScope } from "@/lib/db/types";
import { createApiKey, revokeApiKey, revokeConnectedApp } from "./actions";

export type KeyRow = {
  id: string;
  name: string;
  prefix: string;
  scopes: ApiKeyScope[];
  createdAt: string;
  createdBy: string;
  lastUsedAt: string | null;
  lastUsedClient: string | null;
  expiresAt: string | null;
  status: "active" | "expired" | "revoked";
  canRevoke: boolean;
};

export type AppRow = {
  id: string;
  name: string;
  scopes: ApiKeyScope[];
  connectedAt: string;
  connectedBy: string;
  lastUsedAt: string | null;
};

const SCOPE_INFO: { scope: ApiKeyScope; label: string; description: string }[] = [
  { scope: "campaigns:read", label: "Read campaigns and templates", description: "List campaigns, their sequences and variables, and saved message templates." },
  { scope: "campaigns:write", label: "Create and edit draft campaigns", description: "Create campaigns and write the sequences of draft campaigns. Launching a campaign stays a human action in the app." },
  { scope: "prospects:write", label: "Add and tag prospects", description: "Create prospects, tag them and enroll them in campaigns. This leads to real LinkedIn outreach." },
  { scope: "prospects:read", label: "Look up prospects", description: "Find prospects and see their tags and which campaigns they're in." },
];

const CLIENT_LABEL: Record<string, string> = {
  "claude-code": "Claude Code",
  claude: "Claude",
  cursor: "Cursor",
  codex: "Codex",
  curl: "curl",
};

const ago = (iso: string) => formatDistanceToNowStrict(new Date(iso), { addSuffix: true });

function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      onClick={() => {
        void navigator.clipboard.writeText(value);
        setCopied(true);
        toast.success("Copied");
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? <Check /> : <Copy />} {label}
    </Button>
  );
}

export function ApiKeysManager({ keys, apps, baseUrl, isAdmin }: { keys: KeyRow[]; apps: AppRow[]; baseUrl: string; isAdmin: boolean }) {
  const active = keys.filter((k) => k.status === "active");
  const inactive = keys.filter((k) => k.status !== "active");
  return (
    <div className="space-y-6">
      <Section
        title="Keys"
        description={isAdmin ? "All keys in this workspace" : "Keys you created"}
        actions={<CreateKeyDialog baseUrl={baseUrl} />}
      >
        {keys.length === 0 ? (
          <div className="p-5">
            <EmptyState icon={KeyRound} title="No API keys yet" description="Create a key to connect an AI assistant or script to Recruitcha GTM." action={<CreateKeyDialog baseUrl={baseUrl} />} />
          </div>
        ) : (
          <ul className="divide-y">
            {[...active, ...inactive].map((k) => (
              <KeyItem key={k.id} k={k} />
            ))}
          </ul>
        )}
      </Section>

      <Section
        title="Connected apps"
        description={`Apps connected with "Connect" (OAuth), e.g. claude.ai. Add ${baseUrl.replace(/\/+$/, "")}/mcp as a custom connector to connect one.`}
      >
        {apps.length === 0 ? (
          <p className="px-5 py-4 text-sm text-muted-foreground">No connected apps.</p>
        ) : (
          <ul className="divide-y">
            {apps.map((a) => (
              <AppItem key={a.id} app={a} />
            ))}
          </ul>
        )}
      </Section>

      <Section title="How keys work">
        <ul className="list-disc space-y-1.5 px-9 py-4 text-sm text-muted-foreground">
          <li>A key acts as the person who created it in this workspace. It stops working if they lose the manager role.</li>
          <li>Keys are shown once. Recruitcha GTM only stores a fingerprint, so a lost key cannot be recovered: revoke it and create a new one.</li>
          <li>Assistants preview additions first and can never launch or resume a campaign.</li>
          <li>Everything done with a key is recorded in the audit log.</li>
        </ul>
      </Section>
    </div>
  );
}

function KeyItem({ k }: { k: KeyRow }) {
  const [pending, start] = useTransition();
  const router = useRouter();
  const revoke = () =>
    start(async () => {
      const r = await revokeApiKey({ id: k.id });
      if (!r.ok) toast.error(r.error);
      else toast.success(`Revoked “${k.name}”`);
      router.refresh();
    });
  const dim = k.status !== "active";
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3.5">
      <div className={dim ? "min-w-0 flex-1 opacity-60" : "min-w-0 flex-1"}>
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{k.name}</span>
          <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">{k.prefix}…</code>
          {k.status === "revoked" && <Pill tone="gray">Revoked</Pill>}
          {k.status === "expired" && <Pill tone="amber">Expired</Pill>}
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          {k.scopes.map((s) => SCOPE_INFO.find((i) => i.scope === s)?.label ?? s).join(" · ")}
        </p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Created {ago(k.createdAt)} by {k.createdBy}
          {" · "}
          {k.lastUsedAt ? `Last used ${ago(k.lastUsedAt)}${k.lastUsedClient ? ` from ${CLIENT_LABEL[k.lastUsedClient] ?? k.lastUsedClient}` : ""}` : "Never used"}
          {k.expiresAt && k.status === "active" && ` · Expires ${format(new Date(k.expiresAt), "MMM d, yyyy")}`}
        </p>
      </div>
      {k.canRevoke && (
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button size="sm" variant="outline" disabled={pending}>Revoke</Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Revoke “{k.name}”?</AlertDialogTitle>
              <AlertDialogDescription>Anything using this key, such as an AI assistant or script, loses access immediately. This cannot be undone.</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction className="bg-destructive text-white hover:bg-destructive/90" onClick={revoke}>Revoke key</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </li>
  );
}

function AppItem({ app }: { app: AppRow }) {
  const [pending, start] = useTransition();
  const router = useRouter();
  const disconnect = () =>
    start(async () => {
      const r = await revokeConnectedApp({ id: app.id });
      if (!r.ok) toast.error(r.error);
      else toast.success(`Disconnected ${app.name}`);
      router.refresh();
    });
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3.5">
      <div className="min-w-0 flex-1">
        <span className="font-medium">{app.name}</span>
        <p className="mt-1 text-xs text-muted-foreground">{app.scopes.map((s) => SCOPE_INFO.find((i) => i.scope === s)?.label ?? s).join(" · ")}</p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Connected {ago(app.connectedAt)} by {app.connectedBy} · {app.lastUsedAt ? `Last used ${ago(app.lastUsedAt)}` : "Never used"}
        </p>
      </div>
      <AlertDialog>
        <AlertDialogTrigger asChild>
          <Button size="sm" variant="outline" disabled={pending}>Disconnect</Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect {app.name}?</AlertDialogTitle>
            <AlertDialogDescription>It loses access immediately. You can connect it again later.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction className="bg-destructive text-white hover:bg-destructive/90" onClick={disconnect}>Disconnect</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  );
}

type Expiry = "never" | "30" | "90" | "365";

function CreateKeyDialog({ baseUrl }: { baseUrl: string }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<ApiKeyScope[]>(["campaigns:read", "prospects:read", "prospects:write"]);
  const [expiry, setExpiry] = useState<Expiry>("never");
  const [error, setError] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const router = useRouter();
  const snippets = useMemo(() => (secret ? setupSnippets(baseUrl, secret) : []), [baseUrl, secret]);

  const reset = () => {
    setName("");
    setScopes(["campaigns:read", "prospects:read", "prospects:write"]);
    setExpiry("never");
    setError(null);
    setSecret(null);
  };

  // Clear the form (and the secret) after the close animation, so the dialog
  // doesn't flash back to the empty form while it fades out.
  const closeLater = () => setTimeout(reset, 250);

  const toggle = (s: ApiKeyScope, on: boolean) => setScopes((cur) => (on ? [...new Set([...cur, s])] : cur.filter((x) => x !== s)));

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        // Closing after a key was shown: refresh so it appears in the list.
        if (!o && secret) router.refresh();
        setOpen(o);
        if (!o) closeLater();
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm"><Plus /> Create key</Button>
      </DialogTrigger>
      <DialogContent className={secret ? "sm:max-w-2xl" : "sm:max-w-md"}>
        {secret ? (
          <>
            <DialogHeader>
              <DialogTitle>Your new API key</DialogTitle>
              <DialogDescription>Copy it now. For your security it won&apos;t be shown again.</DialogDescription>
            </DialogHeader>
            <div className="space-y-4">
              <div className="flex gap-2">
                <Input readOnly value={secret} className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} aria-label="API key" />
                <CopyButton value={secret} />
              </div>
              <div className="flex gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs">
                <TriangleAlert className="mt-0.5 size-4 shrink-0" />
                <span>Treat this like a password. Anyone with it can add prospects to your campaigns. Don&apos;t paste it into shared documents or commit it to code.</span>
              </div>
              <div>
                <p className="mb-2 text-sm font-medium">Connect a client</p>
                <Tabs defaultValue={snippets[0]?.id}>
                  <TabsList>
                    {snippets.map((s) => (
                      <TabsTrigger key={s.id} value={s.id}>{s.label}</TabsTrigger>
                    ))}
                  </TabsList>
                  {snippets.map((s) => (
                    <TabsContent key={s.id} value={s.id} className="space-y-2">
                      <p className="text-xs text-muted-foreground">{s.hint}</p>
                      <pre className="max-h-56 overflow-auto rounded-lg bg-muted p-3 font-mono text-xs whitespace-pre-wrap break-all">{s.code}</pre>
                      <CopyButton value={s.code} label="Copy snippet" />
                    </TabsContent>
                  ))}
                </Tabs>
              </div>
            </div>
            <DialogFooter>
              <Button onClick={() => { router.refresh(); setOpen(false); closeLater(); }}>Done</Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Create API key</DialogTitle>
              <DialogDescription>The key will act as you in this workspace.</DialogDescription>
            </DialogHeader>
            <form
              id="create-key"
              className="grid gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                setError(null);
                start(async () => {
                  const r = await createApiKey({ name, scopes, expiresInDays: expiry === "never" ? null : (Number(expiry) as 30 | 90 | 365) });
                  if (!r.ok) return setError(r.error);
                  setSecret(r.data.secret);
                });
              }}
            >
              <FormError message={error} />
              <Field label="Name" htmlFor="api-key-name" hint="Where it will be used, e.g. “Claude Code on my laptop”">
                <Input id="api-key-name" required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} autoFocus />
              </Field>
              <fieldset className="grid gap-2.5">
                <legend className="mb-1 text-[13px] font-medium">Permissions</legend>
                {SCOPE_INFO.map((s) => (
                  <label key={s.scope} className="flex items-start gap-2.5">
                    <Checkbox className="mt-0.5" checked={scopes.includes(s.scope)} onCheckedChange={(v) => toggle(s.scope, v === true)} />
                    <span>
                      <span className="block text-sm">{s.label}</span>
                      <span className="block text-xs text-muted-foreground">{s.description}</span>
                    </span>
                  </label>
                ))}
              </fieldset>
              <Field label="Expires">
                <Select value={expiry} onValueChange={(v) => setExpiry(v as Expiry)}>
                  <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="never">Never</SelectItem>
                    <SelectItem value="30">In 30 days</SelectItem>
                    <SelectItem value="90">In 90 days</SelectItem>
                    <SelectItem value="365">In 1 year</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            </form>
            <DialogFooter>
              <Button type="submit" form="create-key" disabled={pending || !name.trim() || scopes.length === 0}>
                {pending ? "Creating…" : "Create key"}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
