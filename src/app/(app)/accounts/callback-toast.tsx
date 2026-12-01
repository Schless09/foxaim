"use client";
import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

export function CallbackToast({ connected, error }: { connected: boolean; error?: string }) {
  const router = useRouter();
  useEffect(() => {
    if (connected) toast.success("LinkedIn account connected");
    if (error) toast.error(error);
    if (connected || error) router.replace("/accounts");
  }, [connected, error, router]);
  return null;
}
