/** FoxAim registering its own Fathom webhook, with Fathom and the database faked. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../../stubs/fake-supabase";

let db: FakeDb;
let ENV: Record<string, string | undefined>;
let requests: { method?: string; url: string; body: unknown }[];
let status: number;
let onRegister: () => void;

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/env", () => ({ env: () => ENV, appUrl: (p: string) => `${ENV.FOXAIM_APP_URL}${p}` }));
vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
  requests.push({ method: init.method, url, body: init.body ? JSON.parse(String(init.body)) : undefined });
  if (init.method === "DELETE") return new Response(null, { status: 204 });
  onRegister();
  return new Response(JSON.stringify({ id: "wh-1", secret: "whsec_abc" }), { status });
});
const { ensureFathomWebhook, fathomWebhookSecret } = await import("@/lib/fathom/webhook");

const NOW = new Date("2026-12-28T19:00:00Z");
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

beforeEach(() => {
  db = createFakeDb({ fathom_webhook: [] });
  const from = db.client.from.bind(db.client);
  db.client.from = ((t: string) => {
    const b = from(t);
    const insert = b.insert.bind(b);
    b.insert = ((r: object) => insert({ webhook_id: null, secret_encrypted: null, ...r })) as never;
    return b;
  }) as never;
  ENV = { FATHOM_API_KEY: "k", APP_SECRET: "app-secret-for-tests-only-0123456789", FOXAIM_APP_URL: "https://app.example.com" };
  requests = [];
  status = 201;
  onRegister = () => {};
});

describe("ensureFathomWebhook", () => {
  it("registers once, for the key owner's recordings, and keeps the secret encrypted", async () => {
    expect(await ensureFathomWebhook(NOW)).toBe(true);
    expect(await ensureFathomWebhook(NOW)).toBe(false);
    expect(requests).toEqual([{ method: "POST", url: "https://api.fathom.ai/external/v1/webhooks", body: { destination_url: "https://app.example.com/api/webhooks/fathom", triggered_for: ["my_recordings"], include_transcript: true } }]);
    expect(JSON.stringify(db.tables.fathom_webhook)).not.toContain("whsec_abc");
    expect(await fathomWebhookSecret()).toBe("whsec_abc");
  });

  it("does nothing with a secret set by hand, no Fathom key, or an app that isn't on https", async () => {
    for (const over of [{ FATHOM_WEBHOOK_SECRET: "whsec_env" }, { FATHOM_API_KEY: undefined }, { FOXAIM_APP_URL: "http://localhost:3000" }]) {
      ENV = { ...ENV, FATHOM_WEBHOOK_SECRET: undefined, FATHOM_API_KEY: "k", FOXAIM_APP_URL: "https://app.example.com", ...over };
      expect(await ensureFathomWebhook(NOW)).toBe(false);
    }
    expect(requests).toEqual([]);
  });

  it("never registers when it couldn't keep the secret", async () => {
    ENV.APP_SECRET = undefined;
    await expect(ensureFathomWebhook(NOW)).rejects.toThrow(/APP_SECRET/);
    expect(requests).toEqual([]);
  });

  it("retries after a failure, but not while another run may still be registering", async () => {
    status = 500;
    await expect(ensureFathomWebhook(NOW)).rejects.toThrow(/500/);
    status = 201;
    expect(await ensureFathomWebhook(later(5))).toBe(false);
    expect(await ensureFathomWebhook(later(60))).toBe(true);
    expect(requests).toHaveLength(2);
  });

  it("removes the webhook when another run saved its own first", async () => {
    onRegister = () => Object.assign(db.tables.fathom_webhook[0], { secret_encrypted: "theirs" });
    await expect(ensureFathomWebhook(NOW)).rejects.toThrow(/saved one first/);
    expect(requests.at(-1)).toMatchObject({ method: "DELETE", url: expect.stringContaining("wh-1") });
  });
});
