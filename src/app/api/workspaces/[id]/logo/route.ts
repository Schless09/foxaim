import { createClient } from "@/lib/supabase/server";

/**
 * A workspace's logo as an image, for the workspace switcher. Read with the
 * signed-in user's client, so RLS only serves workspaces they belong to.
 * Callers add ?v=<updated_at>, so the response can be cached for a long time.
 */
export async function GET(_req: Request, ctx: RouteContext<"/api/workspaces/[id]/logo">) {
  const { id } = await ctx.params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return new Response(null, { status: 404 });
  const supabase = await createClient();
  const { data } = await supabase.from("workspaces").select("logo_data_url").eq("id", id).is("deleted_at", null).maybeSingle();
  const m = /^data:(image\/(?:png|jpeg|webp|svg\+xml));base64,([A-Za-z0-9+/=]+)$/.exec((data?.logo_data_url as string | null) ?? "");
  if (!m) return new Response(null, { status: 404, headers: { "Cache-Control": "private, max-age=300" } });
  return new Response(Buffer.from(m[2], "base64"), {
    headers: {
      "Content-Type": m[1],
      "Cache-Control": "private, max-age=31536000, immutable",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
