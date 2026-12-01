"use client";
import { useEffect } from "react";
import { Button } from "@/components/ui/button";

export default function AppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => console.error(error), [error]);
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <h1 className="text-lg font-semibold">Something went wrong</h1>
      <p className="max-w-sm text-sm text-muted-foreground">The error was logged{error.digest ? ` (ref ${error.digest})` : ""}. Try again, and if it keeps happening contact support.</p>
      <Button onClick={reset}>Try again</Button>
    </div>
  );
}
