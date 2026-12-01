"use client";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FormError } from "@/components/forms";
import { updatePassword } from "../actions";

export default function ResetPasswordPage() {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold tracking-tight">Choose a new password</h1>
      <form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); start(async () => { const r = await updatePassword({ password }); if (r && !r.ok) setError(r.error); }); }}>
        <FormError message={error} />
        <Field label="New password" htmlFor="pw" hint="At least 10 characters."><Input id="pw" type="password" minLength={10} required value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
        <Button type="submit" disabled={pending}>Update password</Button>
      </form>
    </div>
  );
}
