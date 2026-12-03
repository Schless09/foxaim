import { cn } from "@/lib/utils";

export function Logo({ className, withText = true }: { className?: string; withText?: boolean }) {
  return (
    <span className={cn("inline-flex items-center gap-2 tracking-tight", className)}>
      {/* eslint-disable-next-line @next/next/no-img-element -- static brand mark, no optimization needed */}
      <img src="/brand/recruitcha-mark.svg" alt={withText ? "" : "Recruitcha GTM"} className="size-7 shrink-0" />
      {withText && (
        <span className="whitespace-nowrap">
          <span className="font-semibold">Recruitcha</span> <span className="font-light">GTM</span>
        </span>
      )}
    </span>
  );
}
