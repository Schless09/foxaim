"use client";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";

export default function AppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    console.error(error);
  }, [error]);
  // Errors thrown in the browser carry their message; server errors are reduced to a digest by Next.
  const details = [
    `${error.name}: ${error.message}`,
    error.digest ? `ref ${error.digest}` : null,
    typeof window !== "undefined" ? `page ${window.location.pathname}${window.location.search}` : null,
    `at ${new Date().toISOString()}`,
    error.stack ?? null,
  ].filter(Boolean).join("\n");
  const copy = async () => {
    await navigator.clipboard.writeText(details).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <h1 className="text-lg font-semibold">Something went wrong</h1>
      <p className="max-w-sm text-sm text-muted-foreground">Try again, and if it keeps happening send the details below to support.</p>
      <p className="max-w-lg rounded-md bg-muted px-3 py-2 font-mono text-xs break-words">{error.message || "Unknown error"}{error.digest ? ` (ref ${error.digest})` : ""}</p>
      <div className="flex gap-2">
        <Button onClick={reset}>Try again</Button>
        <Button variant="outline" onClick={copy}>{copied ? "Copied" : "Copy error details"}</Button>
      </div>
      <details className="w-full max-w-2xl text-left">
        <summary className="cursor-pointer text-center text-xs text-muted-foreground">Technical details</summary>
        <pre className="mt-2 max-h-72 overflow-auto rounded-md bg-muted p-3 text-[11px] whitespace-pre-wrap">{details}</pre>
      </details>
    </div>
  );
}
