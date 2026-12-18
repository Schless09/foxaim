import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeDb, type FakeDb } from "../stubs/fake-supabase";
import type { Position } from "@/lib/intel/positions";

let db: FakeDb;
const woken: { prospectId: string; reason: string }[] = [];
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));
vi.mock("@/lib/intel/wake", () => ({
  wakePerson: async (prospectId: string, reason: string) => {
    woken.push({ prospectId, reason });
    return { decisions: 1, followUps: 0 };
  },
}));
const { runLayoffIngest } = await import("@/lib/layoffs/ingest");
const { parseEddWarn } = await import("@/lib/layoffs/edd");
const { mapFyiYear } = await import("@/lib/layoffs/layoffs-fyi");
const { layoffWakes } = await import("@/lib/layoffs/wakes");

const fixture = readFileSync(path.resolve(import.meta.dirname, "../fixtures/edd-warn-sample.xlsx"));
const fyiYear = { layoffEvents: [{ company: "Vanta", slug: "vanta", date: "2026-12-15", count: null, percent: 0.16, source: "https://www.vanta.com/changes-to-vantas-team" }] };
const vanta = { events: [{ date: "2026-12-15", industry: "Security", country: "United States" }], wiki: { extract: "Vanta is based in the San Francisco Bay Area." } };
const now = new Date("2026-12-18T03:41:00Z");

function fresh() {
  db = createFakeDb();
  let rpcCalls = 0;
  (db.client as unknown as { rpc: (name: string) => Promise<unknown> }).rpc = async () => ({ data: ++rpcCalls, error: null });
  woken.length = 0;
}

const fetchers = {
  edd: async () => parseEddWarn(fixture),
  fyiYear: async () => mapFyiYear(fyiYear),
  fyiKeys: async () => new Set(["uber", "vanta"]),
  fyiCompany: async () => vanta,
};

describe("layoff ingest", () => {
  beforeEach(fresh);

  it("stores WARN notices and layoffs.fyi events, enriches and matches", async () => {
    const r = await runLayoffIngest({ now, fetchers });
    expect(r).toMatchObject({ warn: 5, layoffsFyi: 1, enriched: 1, matched: 1 });
    const rows = db.tables.layoff_events;
    expect(rows).toHaveLength(6);
    expect(rows.find((e) => e.company_key === "uber")).toMatchObject({ tech: true, bay_area: true });
    expect(rows.find((e) => e.company_key === "vanta")).toMatchObject({ industry: "Security", bay_area: true, enriched_at: now.toISOString() });
  });

  it("keeps enrichment on the next run, and one source failing doesn't stop the other", async () => {
    await runLayoffIngest({ now, fetchers });
    const r = await runLayoffIngest({ now, fetchers: { ...fetchers, edd: async () => { throw new Error("HTTP 503"); }, fyiKeys: async () => { throw new Error("down"); } } });
    expect(r.warn).toEqual({ error: "HTTP 503" });
    expect(r.layoffsFyi).toBe(1);
    expect(r.enriched).toBe(0);
    expect(db.tables.layoff_events).toHaveLength(6);
    expect(db.tables.layoff_events.find((e) => e.company_key === "vanta")).toMatchObject({ industry: "Security", bay_area: true });
    expect(db.tables.layoff_events.find((e) => e.company_key === "uber")).toMatchObject({ tech: true });
  });
});

describe("layoff wakes", () => {
  beforeEach(fresh);
  const pos = (company: string): Position => ({ title: "Engineer", company, companyKey: null, start: "2022-01", end: null, current: true, location: null, description: null });

  it("records a layoff signal once and wakes the lead", async () => {
    await runLayoffIngest({ now, fetchers });
    const waiting = [
      { workspace_id: "w1", prospect_id: "p1", created_at: "2026-11-01T00:00:00Z" },
      { workspace_id: "w1", prospect_id: "p2", created_at: "2026-12-16T00:00:00Z" }, // waiting since after the layoff
      { workspace_id: "w1", prospect_id: "p3", created_at: "2026-11-01T00:00:00Z" },
    ];
    const profiles = new Map([
      ["p1", { positions: [pos("Airtable")] }],
      ["p2", { positions: [pos("Vanta")] }],
      ["p3", { positions: [pos("Stripe")] }],
    ]);
    expect(await layoffWakes(waiting, profiles, now)).toEqual({ layoffs: 1 });
    expect(woken).toEqual([{ prospectId: "p1", reason: "layoff" }]);
    expect(db.tables.prospect_signals).toHaveLength(1);
    expect(db.tables.prospect_signals[0]).toMatchObject({ prospect_id: "p1", kind: "layoff", detail: { company: "Airtable", employees: 190, where: "San Francisco County" } });
    // The next run finds the same signal and doesn't wake again.
    expect(await layoffWakes(waiting, profiles, now)).toEqual({ layoffs: 0 });
  });
});
