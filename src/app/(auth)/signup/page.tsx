"use client";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useState, useTransition } from "react";
import { useForm } from "react-hook-form";
import { MailCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FormError } from "@/components/forms";
import { signUp } from "../actions";

type V = { fullName: string; email: string; password: string };

function SignupForm() {
  const next = useSearchParams().get("next") ?? undefined;
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string[]>>({});
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const form = useForm<V>();
  const onSubmit = form.handleSubmit((v) =>
    start(async () => {
      setError(null);
      const r = await signUp({ ...v, next });
      if (!r.ok) {
        setError(r.error);
        setFieldErrors(r.fieldErrors ?? {});
      } else if (r.data.needsConfirmation) setSentTo(v.email);
      else window.location.href = next ?? "/onboarding";
    }),
  );
  if (sentTo) {
    return (
      <div className="space-y-4 text-center">
        <div className="mx-auto grid size-12 place-items-center rounded-full bg-brand/10 text-brand"><MailCheck className="size-6" /></div>
        <h1 className="text-xl font-semibold">Check your email</h1>
        <p className="text-sm text-muted-foreground">We sent a confirmation link to <span className="font-medium text-foreground">{sentTo}</span>. Click it to activate your account.</p>
      </div>
    );
  }
  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">Create your account</h1>
        <p className="text-sm text-muted-foreground">Start running LinkedIn outreach with your team.</p>
      </div>
      <form onSubmit={onSubmit} className="grid gap-4">
        <FormError message={error} />
        <Field label="Full name" htmlFor="fullName" error={fieldErrors.fullName?.[0]}>
          <Input id="fullName" autoComplete="name" required {...form.register("fullName")} />
        </Field>
        <Field label="Work email" htmlFor="email" error={fieldErrors.email?.[0]}>
          <Input id="email" type="email" autoComplete="email" required {...form.register("email")} />
        </Field>
        <Field label="Password" htmlFor="password" error={fieldErrors.password?.[0]} hint="At least 10 characters.">
          <Input id="password" type="password" autoComplete="new-password" required {...form.register("password")} />
        </Field>
        <Button type="submit" size="lg" disabled={pending}>{pending ? "Creating account…" : "Create account"}</Button>
        <p className="text-center text-sm text-muted-foreground">
          Already have an account? <Link href="/login" className="font-medium text-foreground hover:underline">Sign in</Link>
        </p>
      </form>
    </div>
  );
}

export default function SignupPage() {
  return <Suspense><SignupForm /></Suspense>;
}
