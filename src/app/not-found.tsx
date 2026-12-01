import Link from "next/link";
import { Button } from "@/components/ui/button";

export default function NotFound() {
  return (
    <div className="flex min-h-svh flex-col items-center justify-center gap-3 px-6 text-center">
      <p className="text-sm font-medium text-muted-foreground">404</p>
      <h1 className="text-xl font-semibold">We couldn&apos;t find that page</h1>
      <p className="max-w-sm text-sm text-muted-foreground">It may have been removed, or it belongs to a workspace you don&apos;t have access to.</p>
      <Button asChild className="mt-2"><Link href="/dashboard">Back to dashboard</Link></Button>
    </div>
  );
}
