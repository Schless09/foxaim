"use client";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { FormError } from "@/components/forms";
import { acceptInvitation } from "@/app/(app)/workspaces/actions";
import { switchWorkspace } from "@/lib/workspace/actions";

export function AcceptInvite({ token, email }: { token: string; email: string }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <div className="space-y-3">
      <FormError message={error} />
      <p className="text-xs text-muted-foreground">Signed in as {email}</p>
      <Button className="w-full" disabled={pending} onClick={() => start(async () => {
        const r = await acceptInvitation({ token });
        if (!r.ok) return setError(r.error);
        if (r.data.workspace_id) await switchWorkspace({ workspaceId: r.data.workspace_id });
        router.replace("/dashboard");
        router.refresh();
      })}>Accept invitation</Button>
    </div>
  );
}
