import type { Metadata } from "next";
import { CircleCheck, CircleAlert } from "lucide-react";
import { createAdminClient } from "@/lib/supabase/admin";
import { ConnectShell, WorkspaceBrand } from "../branding";
import { MarkConnectDone } from "./mark-done";

export const metadata: Metadata = { robots: { index: false, follow: false } };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GENERIC_ERROR = "LinkedIn sign-in didn't finish. Open the link again to retry.";
// Only known messages are shown; anything else in the URL gets the generic one.
const KNOWN_ERRORS = new Set([
  GENERIC_ERROR,
  "This connect link is no longer valid. Ask for a new one.",
  "This LinkedIn account is already connected to another workspace",
  "This LinkedIn account is already connected",
  "Connection attempt expired. Please try again.",
  "Unknown or expired connection attempt",
  "Could not verify the LinkedIn account with Unipile",
  "Only LinkedIn accounts are supported here. Use “Connect email” for mailboxes.",
  "Could not complete the connection. Open the link again to retry.",
  "Invalid callback. Open the link again to retry.",
  "A different LinkedIn account was used to reconnect",
]);

export default async function ConnectDonePage({ searchParams }: PageProps<"/connect/done">) {
  const sp = await searchParams;
  const error = typeof sp.error === "string" ? (KNOWN_ERRORS.has(sp.error) ? sp.error : GENERIC_ERROR) : null;
  const w = typeof sp.w === "string" && UUID.test(sp.w) ? sp.w : null;
  let brand: { name: string; companyName: string | null; logo: string | null } | null = null;
  // Branding only for workspaces that actually issued share links.
  const { count } = w && !error ? await createAdminClient().from("account_connect_links").select("id", { count: "exact", head: true }).eq("workspace_id", w) : { count: 0 };
  if (w && !error && (count ?? 0) > 0) {
    const { data } = await createAdminClient().from("workspaces").select("name, logo_data_url, companies(name)").eq("id", w).is("deleted_at", null).maybeSingle();
    if (data) brand = { name: data.name as string, companyName: (data.companies as unknown as { name: string } | null)?.name ?? null, logo: (data.logo_data_url as string | null) ?? null };
  }
  const who = brand?.companyName ?? brand?.name ?? "the team";
  return (
    <ConnectShell>
      {brand && <WorkspaceBrand {...brand} />}
      {error ? (
        <div className="space-y-3 text-center">
          <CircleAlert className="mx-auto size-10 text-destructive" />
          <h1 className="text-xl font-normal">Not connected</h1>
          <p className="text-sm text-muted-foreground">{error}</p>
        </div>
      ) : (
        <div className="space-y-3 text-center">
          <CircleCheck className="mx-auto size-10 text-success" />
          <h1 className="text-2xl font-normal tracking-[-0.03em]">You&apos;re connected</h1>
          <p className="text-sm text-muted-foreground">Your LinkedIn account is now connected to {who}.</p>
          <p className="text-sm font-medium">You&apos;re all done. Close this tab, and don&apos;t open the link again: that would connect your account a second time.</p>
          <MarkConnectDone />
        </div>
      )}
    </ConnectShell>
  );
}
