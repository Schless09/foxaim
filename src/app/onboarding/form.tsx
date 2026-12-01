"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FormError } from "@/components/forms";
import { createCompany } from "@/lib/workspace/actions";

export function OnboardingForm() {
  const router = useRouter();
  const [companyName, setCompanyName] = useState("");
  const [workspaceName, setWorkspaceName] = useState("Main workspace");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          const r = await createCompany({ companyName, workspaceName });
          if (!r.ok) return setError(r.error);
          router.replace("/dashboard");
          router.refresh();
        });
      }}
    >
      <FormError message={error} />
      <Field label="Company name" htmlFor="c"><Input id="c" autoFocus required value={companyName} onChange={(e) => setCompanyName(e.target.value)} placeholder="Acme Inc." /></Field>
      <Field label="First workspace" htmlFor="w" hint="You can add more later."><Input id="w" required value={workspaceName} onChange={(e) => setWorkspaceName(e.target.value)} /></Field>
      <Button size="lg" disabled={pending}>{pending ? "Creating…" : "Continue"}</Button>
    </form>
  );
}
