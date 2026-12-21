"use client";
import { useState, useTransition } from "react";
import { Check, Link2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Field, FormError } from "@/components/forms";
import type { ApiKeyScope } from "@/lib/db/types";
import type { AuthorizeParams } from "@/lib/oauth/validate";
import { decideAuthorization } from "./actions";

const SCOPE_TEXT: Record<ApiKeyScope, string> = {
  "campaigns:read": "See your campaigns, their sequences and your message templates",
  "campaigns:write": "Create draft campaigns and write their sequences. Only someone in the app can launch a campaign",
  "prospects:read": "Look up your prospects, their tags and which campaigns they're in",
  "prospects:write": "Add and tag prospects in your campaigns, which leads to LinkedIn outreach once a campaign is running",
};

export function ConsentForm(props: {
  clientName: string;
  redirectHost: string;
  scopes: ApiKeyScope[];
  workspaces: { id: string; name: string; company: string }[];
  defaultWorkspaceId: string;
  userEmail: string;
  params: AuthorizeParams;
}) {
  const [workspaceId, setWorkspaceId] = useState(props.defaultWorkspaceId);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  const decide = (approve: boolean) =>
    start(async () => {
      setError(null);
      const r = await decideAuthorization({ params: props.params, workspaceId, approve });
      if (!r.ok) return setError(r.error);
      window.location.assign(r.data.redirectTo);
    });

  return (
    <div className="w-full rounded-xl border bg-card">
      <div className="space-y-2 border-b p-6 text-center">
        <div className="mx-auto grid size-10 place-items-center rounded-full bg-brand/10 text-brand">
          <Link2 className="size-5" />
        </div>
        <h1 className="text-lg font-semibold tracking-tight">
          Connect <span className="break-all">{props.clientName}</span> to Recruitcha GTM
        </h1>
        <p className="text-sm text-muted-foreground">
          Signed in as {props.userEmail}. After you approve, you&apos;ll be sent back to <b className="break-all">{props.redirectHost}</b>.
        </p>
      </div>
      <div className="space-y-5 p-6">
        <FormError message={error} />
        <div>
          <p className="mb-2 text-sm font-medium">{props.clientName} will be able to:</p>
          <ul className="space-y-2">
            {props.scopes.map((s) => (
              <li key={s} className="flex gap-2 text-sm">
                <Check className="mt-0.5 size-4 shrink-0 text-success" />
                <span>{SCOPE_TEXT[s]}</span>
              </li>
            ))}
          </ul>
          <p className="mt-3 text-xs text-muted-foreground">It acts as you, can never launch or resume a campaign, and you can disconnect it anytime in Settings → API keys.</p>
        </div>
        {props.workspaces.length > 1 ? (
          <Field label="Workspace">
            <Select value={workspaceId} onValueChange={setWorkspaceId}>
              <SelectTrigger className="w-full" aria-label="Workspace"><SelectValue /></SelectTrigger>
              <SelectContent>
                {props.workspaces.map((w) => (
                  <SelectItem key={w.id} value={w.id}>{w.name} · {w.company}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        ) : (
          <p className="text-sm">Workspace: <b>{props.workspaces[0].name}</b></p>
        )}
        <div className="flex gap-2">
          <Button variant="outline" className="flex-1" disabled={pending} onClick={() => decide(false)}>Cancel</Button>
          <Button className="flex-1" disabled={pending} onClick={() => decide(true)}>{pending ? "Connecting…" : "Allow access"}</Button>
        </div>
      </div>
    </div>
  );
}
