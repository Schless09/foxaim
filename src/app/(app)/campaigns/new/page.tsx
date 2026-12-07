"use client";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FormError } from "@/components/forms";
import { PageBody } from "@/components/shell/page";
import { AudiencePicker } from "@/components/campaign/audience-picker";
import type { CampaignAudience } from "@/lib/campaigns/audience";
import { createCampaign } from "../actions";

export default function NewCampaignPage() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [audience, setAudience] = useState<CampaignAudience | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <PageBody className="max-w-lg">
      <div className="rounded-2xl border bg-card p-8">
        <h1 className="text-lg font-semibold">New campaign</h1>
        <p className="mb-6 text-sm text-muted-foreground">You&apos;ll pick senders, prospects and the sequence next. Nothing is sent until you launch.</p>
        <form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); start(async () => { if (!audience) return; const r = await createCampaign({ name, audience }); if (!r.ok) return setError(r.error); router.push(`/campaigns/${r.data.id}/edit`); }); }}>
          <FormError message={error} />
          <Field label="Campaign name" htmlFor="name"><Input id="name" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Q1 · Heads of Growth" /></Field>
          <Field label="Who is this campaign for?"><AudiencePicker value={audience} onChange={setAudience} /></Field>
          <Button disabled={pending || !name.trim() || !audience}>{pending ? "Creating…" : "Continue"}</Button>
        </form>
      </div>
    </PageBody>
  );
}
