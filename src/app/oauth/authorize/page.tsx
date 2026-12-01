import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { ShieldAlert } from "lucide-react";
import { Logo } from "@/components/brand/logo";
import { getActiveWorkspace, getUser, getWorkspaces } from "@/lib/auth/context";
import { hasRole } from "@/lib/db/types";
import { redirectHost, resolveAuthorize } from "@/lib/oauth/authorize";
import { readAuthorizeParams } from "@/lib/oauth/validate";
import { ConsentForm } from "./consent";

export const metadata: Metadata = { title: "Connect an app" };

export default async function AuthorizePage({ searchParams }: PageProps<"/oauth/authorize">) {
  const sp = await searchParams;
  const params = readAuthorizeParams(sp);

  const user = await getUser();
  if (!user) {
    // The proxy normally does this; kept so the page is safe on its own.
    const qs = new URLSearchParams(Object.entries(sp).filter(([, v]) => typeof v === "string") as [string, string][]);
    redirect(`/login?next=${encodeURIComponent(`/oauth/authorize?${qs.toString()}`)}`);
  }

  const resolved = await resolveAuthorize(params);
  if (resolved.kind === "redirect") redirect(resolved.url);

  const eligible = (await getWorkspaces()).filter((w) => hasRole(w.role, "manager"));
  const active = await getActiveWorkspace();

  return (
    <div className="flex min-h-svh flex-col items-center px-6 py-8">
      <Logo />
      <div className="flex w-full max-w-md flex-1 items-center py-10">
        {resolved.kind === "fatal" ? (
          <Problem title="Can't connect this app" message={resolved.message} />
        ) : eligible.length === 0 ? (
          <Problem
            title="Manager access needed"
            message="Connecting an app lets it read campaigns and add prospects, which needs the manager role in a workspace. Ask a workspace admin to upgrade your role."
          />
        ) : (
          <ConsentForm
            clientName={resolved.client.client_name}
            redirectHost={redirectHost(resolved.params.redirectUri!)}
            scopes={resolved.scopes}
            workspaces={eligible.map((w) => ({ id: w.id, name: w.name, company: w.company_name }))}
            defaultWorkspaceId={eligible.find((w) => w.id === active?.id)?.id ?? eligible[0].id}
            userEmail={user.email ?? ""}
            params={resolved.params}
          />
        )}
      </div>
    </div>
  );
}

function Problem({ title, message }: { title: string; message: string }) {
  return (
    <div className="w-full rounded-xl border bg-card p-6 text-center">
      <div className="mx-auto mb-3 grid size-10 place-items-center rounded-full bg-destructive/10 text-destructive">
        <ShieldAlert className="size-5" />
      </div>
      <h1 className="font-semibold">{title}</h1>
      <p className="mt-1 text-sm text-muted-foreground">{message}</p>
    </div>
  );
}
