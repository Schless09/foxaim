"use client";
import { useTransition } from "react";
import { ArrowRight } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { startConnectFromLink } from "../actions";

export function StartConnectButton({ token }: { token: string }) {
  const [pending, start] = useTransition();
  return (
    <Button
      size="lg"
      className="w-full"
      disabled={pending}
      onClick={() =>
        start(async () => {
          const r = await startConnectFromLink({ token });
          if (!r.ok) return void toast.error(r.error);
          window.location.href = r.data.link; // Unipile hosted auth
        })
      }
    >
      {pending ? "Opening secure LinkedIn sign-in…" : "Continue to LinkedIn sign-in"}
      {!pending && <ArrowRight />}
    </Button>
  );
}
