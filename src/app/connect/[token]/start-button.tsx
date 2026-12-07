"use client";
import { useEffect, useState, useTransition } from "react";
import { ArrowRight, CircleAlert, Clock } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { startConnectFromLink } from "../actions";
import { connectAttemptKey, readAttempt, type ConnectAttempt } from "../attempt";

/**
 * Every click starts a fresh LinkedIn sign-in, and every finished sign-in becomes
 * its own account at Unipile. So the page says up front not to refresh or reopen,
 * and remembers (in this browser) that a sign-in was started from this link.
 */
export function StartConnectButton({ token }: { token: string }) {
  const [pending, start] = useTransition();
  const [leaving, setLeaving] = useState(false);
  const [previous, setPrevious] = useState<(ConnectAttempt & { mins: number }) | null>(null);
  const [retry, setRetry] = useState(false);

  useEffect(() => {
    const sync = () => {
      const a = readAttempt(token);
      setPrevious(a && { ...a, mins: Math.max(1, Math.round((Date.now() - a.startedAt) / 60_000)) });
      setLeaving(false); // back from Unipile via the browser cache
    };
    sync();
    window.addEventListener("pageshow", sync);
    return () => window.removeEventListener("pageshow", sync);
  }, [token]);

  const begin = () =>
    start(async () => {
      const r = await startConnectFromLink({ token });
      if (!r.ok) return void toast.error(r.error);
      setLeaving(true);
      try {
        localStorage.setItem(connectAttemptKey(token), JSON.stringify({ startedAt: Date.now() } satisfies ConnectAttempt));
      } catch {
        /* storage blocked: the notice above still applies */
      }
      window.location.href = r.data.link; // Unipile hosted auth
    });

  const busy = pending || leaving;

  if (previous && !retry) {
    const { mins } = previous;
    return (
      <div className="grid gap-3 rounded-lg border border-warning/40 bg-warning/10 p-4 text-sm">
        <p className="flex gap-2 font-medium">
          <CircleAlert className="mt-0.5 size-4 shrink-0 text-warning" />
          {previous.doneAt ? "You already connected from this browser." : `You started connecting from this browser ${mins} minute${mins === 1 ? "" : "s"} ago.`}
        </p>
        <p className="text-muted-foreground">
          {previous.doneAt
            ? "There's nothing else to do. Starting again would connect your account a second time."
            : "If you finished signing in to LinkedIn, you're all set and don't need to do anything else. If that sign-in tab is still open, go back to it and let it finish. Starting again would connect your account a second time."}
        </p>
        <Button variant="outline" size="sm" className="w-fit" onClick={() => setRetry(true)}>
          My sign-in failed, start again
        </Button>
      </div>
    );
  }

  return (
    <div className="grid gap-3">
      <div className="flex gap-2 rounded-lg border bg-muted/50 p-3 text-sm">
        <Clock className="mt-0.5 size-4 shrink-0 text-primary" />
        <p>
          <span className="font-medium">This can take a few minutes.</span>{" "}
          <span className="text-muted-foreground">
            Once you start, stay in that tab until you see &ldquo;You&apos;re connected&rdquo;. Don&apos;t refresh, press Back, or open this link again,
            even if a step seems slow: each new attempt connects your account again.
          </span>
        </p>
      </div>
      <Button size="lg" className="w-full" disabled={busy} onClick={begin}>
        {busy ? "Opening secure LinkedIn sign-in…" : "Continue to LinkedIn sign-in"}
        {!busy && <ArrowRight />}
      </Button>
    </div>
  );
}
