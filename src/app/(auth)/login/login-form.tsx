"use client";
import Link from "next/link";
import { useState, useTransition } from "react";
import { useForm } from "react-hook-form";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FormError } from "@/components/forms";
import { sendMagicLink, signIn } from "../actions";

type Mode = "password" | "magic";

export function LoginForm({ next, initialError }: { next?: string; initialError?: string }) {
  const [mode, setMode] = useState<Mode>("password");
  const [error, setError] = useState<string | null>(initialError ?? null);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const form = useForm<{ email: string; password: string }>();

  const onSubmit = form.handleSubmit((v) =>
    start(async () => {
      setError(null);
      if (mode === "magic") {
        const r = await sendMagicLink({ email: v.email, next });
        if (r && !r.ok) setError(r.error);
        else setSentTo(v.email);
        return;
      }
      const r = await signIn({ ...v, next });
      if (r && !r.ok) setError(r.error);
    }),
  );

  const switchMode = (m: Mode) => {
    setMode(m);
    setError(null);
    setSentTo(null);
  };

  if (sentTo) {
    return (
      <div className="grid gap-4 text-sm">
        <p>
          If an account exists for <span className="font-medium">{sentTo}</span>, we just emailed it a sign-in link. It works once and expires shortly.
        </p>
        <p className="text-muted-foreground">Open it in this browser to sign in.</p>
        <Button type="button" variant="outline" onClick={() => switchMode("magic")}>Use a different email</Button>
        <button type="button" className="text-sm text-muted-foreground hover:text-foreground" onClick={() => switchMode("password")}>
          Sign in with password instead
        </button>
      </div>
    );
  }

  return (
    <form onSubmit={onSubmit} className="grid gap-4">
      <FormError message={error} />
      <Field label="Email" htmlFor="email">
        <Input id="email" type="email" autoComplete="email" required {...form.register("email")} />
      </Field>
      {mode === "password" && (
        <Field label={<span className="flex w-full justify-between">Password <Link href="/forgot-password" className="text-xs font-normal text-muted-foreground hover:text-foreground">Forgot?</Link></span>} htmlFor="password">
          <Input id="password" type="password" autoComplete="current-password" required {...form.register("password", { shouldUnregister: true })} />
        </Field>
      )}
      <Button type="submit" size="lg" disabled={pending}>
        {mode === "magic" ? (pending ? "Sending link…" : "Email me a sign-in link") : pending ? "Signing in…" : "Sign in"}
      </Button>
      <button
        type="button"
        className="text-sm text-muted-foreground hover:text-foreground"
        onClick={() => switchMode(mode === "password" ? "magic" : "password")}
      >
        {mode === "password" ? "Email me a sign-in link instead" : "Sign in with password instead"}
      </button>
      <p className="text-center text-sm text-muted-foreground">
        New here? <Link href={`/signup${next ? `?next=${encodeURIComponent(next)}` : ""}`} className="font-medium text-foreground hover:underline">Create an account</Link>
      </p>
    </form>
  );
}
