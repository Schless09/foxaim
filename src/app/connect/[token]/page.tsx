import type { Metadata } from "next";
import { ShieldCheck, Lock, Puzzle, ExternalLink } from "lucide-react";
import { lookupConnectLink, STATE_MESSAGES } from "@/lib/accounts/connect-links";
import { ConnectShell, WorkspaceBrand } from "../branding";
import { StartConnectButton } from "./start-button";

const UNILOGIN_URL = "https://chromewebstore.google.com/detail/unilogin/kmmoommiihbcemaebamojhchnnjhbkkl";

export const metadata: Metadata = { robots: { index: false, follow: false } };

export default async function ConnectLinkPage({ params }: PageProps<"/connect/[token]">) {
  const { token } = await params;
  const found = await lookupConnectLink(token);

  if (!found) {
    return (
      <ConnectShell>
        <div className="space-y-2 text-center">
          <h1 className="text-xl font-normal">This link isn&apos;t valid</h1>
          <p className="text-sm text-muted-foreground">Check that you copied the whole link, or ask the person who sent it for a new one.</p>
        </div>
      </ConnectShell>
    );
  }

  const { workspace, state } = found;
  const who = workspace.companyName ?? workspace.name;
  return (
    <ConnectShell>
      <WorkspaceBrand {...workspace} />
      {state !== "active" ? (
        <div className="space-y-2 text-center">
          <h1 className="text-xl font-normal">Link unavailable</h1>
          <p className="text-sm text-muted-foreground">{STATE_MESSAGES[state]}</p>
        </div>
      ) : (
        <>
          <div className="space-y-2 text-center">
            {found.target ? (
              <>
                <h1 className="text-2xl font-normal tracking-[-0.03em] text-balance">Reconnect your LinkedIn account to {who}</h1>
                <p className="text-sm text-muted-foreground">
                  LinkedIn signed {found.target.displayName ? <span className="font-medium text-foreground">{found.target.displayName}</span> : "your account"} out
                  of Recruitcha GTM, so {who}&apos;s campaigns from it are paused. Sign in again to resume them. Use the same LinkedIn account as before.
                </p>
              </>
            ) : (
              <>
                <h1 className="text-2xl font-normal tracking-[-0.03em] text-balance">Connect your LinkedIn account to {who}</h1>
                <p className="text-sm text-muted-foreground">
                  {who} uses Recruitcha GTM for LinkedIn outreach. Connecting lets them send connection requests and messages from your account, and see its
                  conversations and connections.
                </p>
              </>
            )}
          </div>
          <ul className="space-y-3 text-sm">
            <li className="flex gap-3"><Lock className="mt-0.5 size-4 shrink-0 text-primary" /><span>You sign in on a secure LinkedIn login page run by Unipile, our LinkedIn partner. Your password is never shared with {who} or Recruitcha GTM.</span></li>
            <li className="flex gap-3"><ShieldCheck className="mt-0.5 size-4 shrink-0 text-primary" /><span>Daily limits and pacing protect your account. Ask {who} to disconnect it at any time.</span></li>
          </ul>
          <ol className="space-y-4">
            <li className="flex gap-3">
              <span className="grid size-6 shrink-0 place-items-center rounded-full bg-primary text-xs font-medium text-primary-foreground">1</span>
              <div className="grid gap-2">
                <p className="text-sm">
                  <span className="font-medium">Install the UniLogin extension for Google Chrome.</span>{" "}
                  <span className="text-muted-foreground">It connects your LinkedIn from your own browser, so LinkedIn sees a normal sign-in.</span>
                </p>
                <a href={UNILOGIN_URL} target="_blank" rel="noopener noreferrer" className="inline-flex w-fit items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-sm font-medium hover:bg-accent">
                  <Puzzle className="size-4 text-primary" />
                  Get UniLogin from the Chrome Web Store
                  <ExternalLink className="size-3.5 text-muted-foreground" />
                </a>
              </div>
            </li>
            <li className="flex gap-3">
              <span className="grid size-6 shrink-0 place-items-center rounded-full bg-primary text-xs font-medium text-primary-foreground">2</span>
              <div className="grid flex-1 gap-2">
                <p className="text-sm">
                  <span className="font-medium">Continue to LinkedIn sign-in</span>{" "}
                  <span className="text-muted-foreground">and choose the UniLogin tab.</span>
                </p>
                <StartConnectButton token={token} />
              </div>
            </li>
          </ol>
          {found.link.label && !found.target && <p className="text-center text-xs text-muted-foreground">Link: {found.link.label}</p>}
        </>
      )}
    </ConnectShell>
  );
}
