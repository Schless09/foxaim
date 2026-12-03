import { Logo } from "@/components/brand/logo";

/** The inviting workspace's logo (or initial) and name, so the visitor knows who they're connecting to. */
export function WorkspaceBrand({ name, companyName, logo }: { name: string; companyName: string | null; logo: string | null }) {
  const title = companyName && companyName !== name ? `${companyName} · ${name}` : name;
  return (
    <div className="flex flex-col items-center gap-3 text-center">
      {logo ? (
        // eslint-disable-next-line @next/next/no-img-element -- inline data URL uploaded by the workspace admin
        <img src={logo} alt={`${title} logo`} className="max-h-16 max-w-48 object-contain" />
      ) : (
        <span className="grid size-14 place-items-center rounded-2xl bg-primary text-2xl font-semibold text-primary-foreground">{(companyName ?? name).slice(0, 1).toUpperCase()}</span>
      )}
      <p className="text-sm font-medium text-muted-foreground">{title}</p>
    </div>
  );
}

export function ConnectShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="bg-recruitcha-glow flex min-h-svh flex-col items-center justify-center px-6 py-12">
      <div className="w-full max-w-md space-y-6 rounded-2xl border bg-card p-8 shadow-sm">{children}</div>
      <p className="mt-6 flex items-center gap-2 text-xs text-muted-foreground">
        Powered by <Logo className="text-xs [&_img]:size-4" />
      </p>
    </div>
  );
}
