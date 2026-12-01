"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";

export function DocsNav({ docs }: { docs: { slug: string; title: string }[] }) {
  const path = usePathname();
  return (
    <nav className="flex min-w-0 items-center gap-0.5 text-sm sm:gap-1">
      {docs.map((d) => {
        const href = `/docs/${d.slug}`;
        const active = path === href;
        return (
          <Link
            key={d.slug}
            href={href}
            aria-current={active ? "page" : undefined}
            className={cn("rounded-md px-2 py-1.5 whitespace-nowrap transition-colors sm:px-2.5 hover:text-foreground", active ? "bg-muted font-medium text-foreground" : "text-muted-foreground")}
          >
            {d.title}
          </Link>
        );
      })}
    </nav>
  );
}
