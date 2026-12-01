import { cn } from "@/lib/utils";

export function Logo({ className, withText = true }: { className?: string; withText?: boolean }) {
  return (
    <span className={cn("inline-flex items-center gap-2 font-semibold tracking-tight", className)}>
      <span className="grid size-6 place-items-center rounded-md bg-brand text-brand-foreground">
        <svg viewBox="0 0 24 24" className="size-3.5" fill="currentColor" aria-hidden>
          <path d="M4 3l5 6h6l5-6v9a8 8 0 01-16 0V3z" />
        </svg>
      </span>
      {withText && <span>Foxaim</span>}
    </span>
  );
}
