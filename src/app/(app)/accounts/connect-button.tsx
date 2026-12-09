"use client";
import { useTransition } from "react";
import { Link2, Plus, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { connectAccount, createAccountReconnectLink, reconnectAccount } from "./actions";

export function ConnectAccountButton({ reconnectId, size = "default", variant = "default" }: { reconnectId?: string; size?: "default" | "sm"; variant?: "default" | "outline" }) {
  const [pending, start] = useTransition();
  return (
    <Button
      size={size}
      variant={variant}
      disabled={pending}
      onClick={() =>
        start(async () => {
          const r = reconnectId ? await reconnectAccount({ accountId: reconnectId }) : await connectAccount({});
          if (!r.ok) return void toast.error(r.error);
          window.location.href = r.data.link; // Unipile hosted auth
        })
      }
    >
      {reconnectId ? <RefreshCw /> : <Plus />}
      {pending ? "Opening secure login…" : reconnectId ? "Reconnect" : "Connect LinkedIn account"}
    </Button>
  );
}

/**
 * Copies a single-use link the account's owner can open to reconnect it themselves,
 * for when you can't sign in to their LinkedIn.
 */
export function CopyReconnectLinkButton({ accountId, name }: { accountId: string; name?: string | null }) {
  const [pending, start] = useTransition();
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={pending}
      onClick={() =>
        start(async () => {
          const r = await createAccountReconnectLink({ accountId });
          if (!r.ok) return void toast.error(r.error);
          try {
            await navigator.clipboard.writeText(r.data.url);
            toast.success(`Reconnect link copied. Send it to ${name ?? "the account owner"}: it works once and expires in ${r.data.expiresInDays} days.`);
          } catch {
            window.prompt("Copy this reconnect link:", r.data.url);
          }
        })
      }
    >
      <Link2 />
      {pending ? "Creating link…" : "Copy reconnect link"}
    </Button>
  );
}
