import { redirect } from "next/navigation";
import { getUser, getWorkspaces } from "@/lib/auth/context";
import { Logo } from "@/components/brand/logo";
import { OnboardingForm } from "./form";

export const metadata = { title: "Get started" };

export default async function OnboardingPage() {
  const user = await getUser();
  if (!user) redirect("/login");
  if ((await getWorkspaces()).length > 0) redirect("/dashboard");
  return (
    <div className="flex min-h-svh flex-col items-center justify-center bg-muted/30 px-6">
      <div className="w-full max-w-md space-y-8">
        <Logo className="justify-center" />
        <div className="rounded-2xl border bg-card p-8 shadow-sm">
          <div className="mb-6 space-y-1">
            <h1 className="text-xl font-semibold tracking-tight">Set up your company</h1>
            <p className="text-sm text-muted-foreground">Companies hold your team and billing. Workspaces separate clients, brands or teams.</p>
          </div>
          <OnboardingForm />
        </div>
      </div>
    </div>
  );
}
