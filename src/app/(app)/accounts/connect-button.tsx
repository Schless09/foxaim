"use client";
import { useTransition } from "react";
import { Plus, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { connectAccount, reconnectAccount } from "./actions";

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
