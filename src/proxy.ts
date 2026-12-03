import { NextResponse, type NextRequest } from "next/server";
import { createServerClient } from "@supabase/ssr";

const PUBLIC_PATHS = ["/login", "/signup", "/auth", "/api/webhooks", "/api/cron", "/invite", "/forgot-password", "/connect"];
// /reset-password requires the recovery session created by /auth/callback.

/** Refreshes the Supabase session cookie and gates app routes behind auth. */
export async function proxy(request: NextRequest) {
  // Public API, MCP and OAuth endpoints: authenticated per request with API keys,
  // OAuth tokens or client credentials (src/lib/api/auth.ts, src/lib/oauth),
  // never with session cookies, so skip the session refresh entirely. Public docs
  // are static pages that need no session either.
  const p = request.nextUrl.pathname;
  if (p === "/api/v1" || p.startsWith("/api/v1/") || p === "/mcp" || p.startsWith("/.well-known/") || p.startsWith("/api/oauth/") || p === "/docs" || p.startsWith("/docs/")) {
    return NextResponse.next();
  }
  // Supabase falls back to the Site URL root (/?code=...) when an email redirect
  // isn't on its allowlist. Forward the code to the callback before the auth gate
  // below would send a signed-out visitor to /login and drop it.
  if (p === "/" && request.nextUrl.searchParams.has("code")) {
    const url = request.nextUrl.clone();
    url.pathname = "/auth/callback";
    url.search = new URLSearchParams({
      code: request.nextUrl.searchParams.get("code")!,
      next: request.nextUrl.searchParams.get("next") ?? "/dashboard",
    }).toString();
    return NextResponse.redirect(url);
  }
  let response = NextResponse.next({ request });
  const supabase = createServerClient(process.env.FOXAIM_SUPABASE_URL!, process.env.FOXAIM_SUPABASE_PUBLISHABLE_KEY!, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
        response = NextResponse.next({ request });
        cookiesToSet.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
      },
    },
  });

  const { data } = await supabase.auth.getUser();
  const path = request.nextUrl.pathname;
  const isPublic = PUBLIC_PATHS.some((p) => path === p || path.startsWith(`${p}/`));

  if (!data.user && !isPublic) {
    if (path.startsWith("/api/")) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    url.search = path === "/" ? "" : `?next=${encodeURIComponent(path + request.nextUrl.search)}`;
    return NextResponse.redirect(url);
  }
  if (data.user && (path === "/login" || path === "/signup")) {
    const url = request.nextUrl.clone();
    url.pathname = "/dashboard";
    url.search = "";
    return NextResponse.redirect(url);
  }
  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)"],
};
