"use client";
import Link from "next/link";
import { useState, useTransition } from "react";
import { useForm } from "react-hook-form";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FormError } from "@/components/forms";
import { signIn } from "../actions";

export function LoginForm({ next, initialError }: { next?: string; initialError?: string }) {
  const [error, setError] = useState<string | null>(initialError ?? null);
  const [pending, start] = useTransition();
  const form = useForm<{ email: string; password: string }>();
  const onSubmit = form.handleSubmit((v) =>
    start(async () => {
      setError(null);
      const r = await signIn({ ...v, next });
      if (r && !r.ok) setError(r.error);
    }),
  );
  return (
    <form onSubmit={onSubmit} className="grid gap-4">
      <FormError message={error} />
      <Field label="Email" htmlFor="email">
        <Input id="email" type="email" autoComplete="email" required {...form.register("email")} />
      </Field>
      <Field label={<span className="flex w-full justify-between">Password <Link href="/forgot-password" className="text-xs font-normal text-muted-foreground hover:text-foreground">Forgot?</Link></span>} htmlFor="password">
        <Input id="password" type="password" autoComplete="current-password" required {...form.register("password")} />
      </Field>
      <Button type="submit" size="lg" disabled={pending}>{pending ? "Signing in…" : "Sign in"}</Button>
      <p className="text-center text-sm text-muted-foreground">
        New here? <Link href={`/signup${next ? `?next=${encodeURIComponent(next)}` : ""}`} className="font-medium text-foreground hover:underline">Create an account</Link>
      </p>
    </form>
  );
}
