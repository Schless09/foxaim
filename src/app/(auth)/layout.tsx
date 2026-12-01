import { Logo } from "@/components/brand/logo";

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="grid min-h-svh lg:grid-cols-2">
      <div className="flex flex-col px-6 py-8 sm:px-10">
        <Logo />
        <div className="flex flex-1 items-center justify-center py-12">
          <div className="w-full max-w-sm">{children}</div>
        </div>
      </div>
      <div className="relative hidden overflow-hidden border-l bg-muted/40 lg:block">
        <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top_right,color-mix(in_oklch,var(--brand)_14%,transparent),transparent_60%)]" />
        <div className="relative flex h-full flex-col justify-end p-12">
          <blockquote className="max-w-md space-y-3">
            <p className="text-2xl font-medium tracking-tight text-balance">
              Every connection, every reply, every LinkedIn account. One calm inbox.
            </p>
            <p className="text-sm text-muted-foreground">
              Multi-account campaigns with safety limits enforced on every action.
            </p>
          </blockquote>
        </div>
      </div>
    </div>
  );
}
