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
      <div className="bg-recruitcha-glow relative hidden overflow-hidden border-l lg:block">
        <div className="relative flex h-full flex-col justify-end p-12">
          <blockquote className="max-w-lg space-y-4">
            <p className="text-4xl font-normal tracking-[-0.04em] text-balance">
              Smarter Prospecting <span className="bg-gradient-to-r from-[#4f46e5] to-[#8b5cf6] bg-clip-text text-transparent">on Autopilot</span>
            </p>
            <p className="text-base font-light text-muted-foreground">
              Every connection, every reply, every LinkedIn account.
              <br />
              Safety limits enforced on every action.
            </p>
          </blockquote>
        </div>
      </div>
    </div>
  );
}
