import Link from "next/link";
import { Logo } from "@/components/brand/logo";
import { Button } from "@/components/ui/button";
import { DOCS } from "@/lib/docs";
import { DocsNav } from "./nav";

export default function DocsLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-svh flex-col bg-background">
      <header className="sticky top-0 z-20 border-b bg-background/90 backdrop-blur">
        <div className="mx-auto flex h-14 max-w-6xl items-center gap-2 px-4 sm:gap-4 sm:px-8">
          <Link href="/docs" className="flex items-center gap-2">
            <Logo />
            <span className="hidden text-sm text-muted-foreground sm:inline">Docs</span>
          </Link>
          <DocsNav docs={DOCS.map((d) => ({ slug: d.slug, title: d.title }))} />
          <Button asChild size="sm" variant="outline" className="ml-auto">
            <Link href="/login">Sign in</Link>
          </Button>
        </div>
      </header>
      <div className="flex-1">{children}</div>
      <footer className="border-t">
        <div className="mx-auto max-w-6xl px-4 py-6 text-xs text-muted-foreground sm:px-8">
          Need an API key or want to connect an app? Sign in and open Settings → API keys.
        </div>
      </footer>
    </div>
  );
}
