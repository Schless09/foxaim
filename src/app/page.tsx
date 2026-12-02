import { redirect } from "next/navigation";

/**
 * When Supabase can't use the requested email redirect (not on the project's
 * Redirect URLs list), it falls back to the Site URL root with ?code=...
 * Hand that code to the callback instead of dropping it.
 */
export default async function Home({ searchParams }: PageProps<"/">) {
  const sp = await searchParams;
  const code = typeof sp.code === "string" ? sp.code : null;
  if (code) {
    const next = typeof sp.next === "string" ? sp.next : "/dashboard";
    redirect(`/auth/callback?${new URLSearchParams({ code, next }).toString()}`);
  }
  const error = typeof sp.error_description === "string" || typeof sp.error === "string";
  if (error) redirect("/login?error=auth");
  redirect("/dashboard");
}
