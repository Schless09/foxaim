"use server";
import { redirect } from "next/navigation";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { action, UserFacingError } from "@/lib/actions";
import { clientIp, enforceRateLimit } from "@/lib/rate-limit";
import { appUrl } from "@/lib/env";

const safeNext = (n?: string) => (n && n.startsWith("/") && !n.startsWith("//") ? n : "/dashboard");

export const signIn = action(
  z.object({ email: z.string().email(), password: z.string().min(1), next: z.string().optional() }),
  async ({ email, password, next }) => {
    await enforceRateLimit(`login:${await clientIp()}`, 20, 300);
    await enforceRateLimit(`login:${email.toLowerCase()}`, 8, 300);
    const supabase = await createClient();
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) {
      if (/confirm/i.test(error.message)) throw new UserFacingError("Please confirm your email address first. Check your inbox.");
      throw new UserFacingError("Invalid email or password.");
    }
    redirect(safeNext(next));
  },
);

/**
 * Passwordless sign-in: emails a one-time link that lands on /auth/callback.
 * Existing accounts only (sign-up stays on /signup so we collect a name), and the
 * response is identical either way so it never reveals whether an email is registered.
 */
export const sendMagicLink = action(
  z.object({ email: z.string().email("Enter a valid email"), next: z.string().optional() }),
  async ({ email, next }) => {
    await enforceRateLimit(`magic:${await clientIp()}`, 10, 3600);
    await enforceRateLimit(`magic:${email.toLowerCase()}`, 3, 900);
    const supabase = await createClient();
    await supabase.auth.signInWithOtp({
      email,
      options: { shouldCreateUser: false, emailRedirectTo: appUrl(`/auth/callback?next=${encodeURIComponent(safeNext(next))}`) },
    });
    return { sent: true };
  },
);

export const signUp = action(
  z.object({
    fullName: z.string().trim().min(1, "Enter your name").max(100),
    email: z.string().email("Enter a valid email"),
    password: z.string().min(10, "Use at least 10 characters").max(128),
    next: z.string().optional(),
  }),
  async ({ fullName, email, password, next }) => {
    await enforceRateLimit(`signup:${await clientIp()}`, 5, 3600);
    const supabase = await createClient();
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: { data: { full_name: fullName }, emailRedirectTo: appUrl(`/auth/callback?next=${encodeURIComponent(safeNext(next ?? "/onboarding"))}`) },
    });
    if (error) throw new UserFacingError(error.message);
    // With email confirmation enabled, there is no session until the link is clicked.
    return { needsConfirmation: !data.session };
  },
);

export const requestPasswordReset = action(z.object({ email: z.string().email() }), async ({ email }) => {
  await enforceRateLimit(`reset:${await clientIp()}`, 5, 3600);
  const supabase = await createClient();
  await supabase.auth.resetPasswordForEmail(email, { redirectTo: appUrl("/auth/callback?next=/reset-password") });
  return { sent: true }; // never reveal whether the email exists
});

export const updatePassword = action(z.object({ password: z.string().min(10).max(128) }), async ({ password }) => {
  const supabase = await createClient();
  const { error } = await supabase.auth.updateUser({ password });
  if (error) throw new UserFacingError(error.message);
  redirect("/dashboard");
});
