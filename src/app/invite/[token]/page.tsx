import Link from "next/link";
import { getUser } from "@/lib/auth/context";
import { Logo } from "@/components/brand/logo";
import { Button } from "@/components/ui/button";
import { AcceptInvite } from "./accept";

export const metadata = { title: "Join workspace" };

export default async function InvitePage({ params }: PageProps<"/invite/[token]">) {
  const { token } = await params;
  const user = await getUser();
  const next = encodeURIComponent(`/invite/${token}`);
  return (
    <div className="flex min-h-svh flex-col items-center justify-center bg-muted/30 px-6">
      <div className="w-full max-w-sm space-y-6 rounded-2xl border bg-card p-8 text-center">
        <Logo className="justify-center" />
        <div className="space-y-1">
          <h1 className="text-lg font-semibold">You&apos;ve been invited</h1>
          <p className="text-sm text-muted-foreground">Join your team&apos;s workspace to collaborate on LinkedIn outreach.</p>
        </div>
        {user ? (
          <AcceptInvite token={token} email={user.email ?? ""} />
        ) : (
          <div className="grid gap-2">
            <Button asChild><Link href={`/signup?next=${next}`}>Create an account</Link></Button>
            <Button variant="outline" asChild><Link href={`/login?next=${next}`}>I already have an account</Link></Button>
          </div>
        )}
      </div>
    </div>
  );
}
