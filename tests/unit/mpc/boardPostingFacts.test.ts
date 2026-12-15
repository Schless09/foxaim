import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  mpcPayFromAshby,
  mpcPayFromGreenhouse,
  mpcPayFromLever,
  mpcWorkModelFromField,
  mpcWorkModelFromGreenhouseMetadata,
  mpcWorkModelFromText,
} from "@/lib/mpc/boardPostingFacts";
import { mpcSearchJobFactUpdates, type MpcStoredJobFacts } from "@/lib/mpc/sharedSearchPlan";

// Pay was stored on 16% of jobs and work model on 42%: the warehouse drops a board listing's
// description after a while, and nothing read the boards' own pay / workplace fields.

describe("pay from each board's own fields", () => {
  it("Greenhouse pay_input_ranges, in cents", () => {
    assert.deepEqual(
      mpcPayFromGreenhouse([{ min_cents: 19000000, max_cents: 23000000, currency_type: "USD", title: "Annual Salary:" }]),
      { min: 190000, max: 230000, currency: "USD", period: "year" }
    );
    assert.equal(mpcPayFromGreenhouse([{ min_cents: 7400, max_cents: 7400, currency_type: "USD", title: "Hourly Pay" }])?.period, "hour");
    assert.equal(mpcPayFromGreenhouse([]), null);
  });

  it("Ashby compensation.summaryComponents, the salary part", () => {
    const compensation = {
      summaryComponents: [
        { compensationType: "EquityPercentage", interval: "1 YEAR", minValue: 0.1, maxValue: 0.2 },
        { compensationType: "Salary", interval: "1 YEAR", currencyCode: "USD", minValue: 170000, maxValue: 235000 },
      ],
    };
    assert.deepEqual(mpcPayFromAshby(compensation), { min: 170000, max: 235000, currency: "USD", period: "year" });
    assert.equal(mpcPayFromAshby({ summaryComponents: [] }), null);
  });

  it("Lever salaryRange", () => {
    assert.deepEqual(mpcPayFromLever({ min: 85000, max: 175000, currency: "USD", interval: "per-year-salary" }), {
      min: 85000,
      max: 175000,
      currency: "USD",
      period: "year",
    });
    assert.equal(mpcPayFromLever({ min: 45, max: 60, currency: "USD", interval: "per-hour-wage" })?.period, "hour");
  });

  it("drops a band no job pays (bad data)", () => {
    assert.equal(mpcPayFromLever({ min: 5, max: 9, currency: "USD", interval: "per-year-salary" }), null);
  });
});

describe("work model", () => {
  it("from the boards' own fields", () => {
    assert.equal(mpcWorkModelFromField("OnSite"), "onsite");
    assert.equal(mpcWorkModelFromField("Hybrid"), "hybrid");
    assert.equal(mpcWorkModelFromField("remote"), "remote");
    assert.equal(mpcWorkModelFromField(null), "");
    assert.equal(mpcWorkModelFromGreenhouseMetadata([{ name: "Location Type", value: "On-Site" }]), "onsite");
    assert.equal(mpcWorkModelFromGreenhouseMetadata([{ name: "Department", value: "Remote team" }]), "");
  });

  it("from the posting text only when it's clear", () => {
    assert.equal(mpcWorkModelFromText("This role is fully remote within the US."), "remote");
    assert.equal(mpcWorkModelFromText("We work hybrid, 3 days a week in our SF office."), "hybrid");
    assert.equal(mpcWorkModelFromText("This position is based onsite in Palo Alto."), "onsite");
    assert.equal(mpcWorkModelFromText("You'll be in the office five days a week."), "");
    assert.equal(mpcWorkModelFromText("We work 5 days a week in the office."), "onsite");
  });

  it("never from a perk or an either-or", () => {
    assert.equal(mpcWorkModelFromText("Perks: remote work stipend, onsite gym, catered lunch."), "");
    assert.equal(mpcWorkModelFromText("This role can be hybrid or fully remote."), "");
    assert.equal(mpcWorkModelFromText("Onsite interviews in our New York office."), "");
  });
});

describe("filling in stored jobs", () => {
  const none = { pay: null, flags: [] as never[] };
  const have = (terms: MpcStoredJobFacts["terms"] = none, work_model = ""): MpcStoredJobFacts => ({ terms, work_model });
  const pay = { min: 150000, max: 180000, currency: "USD", period: "year" as const };
  const h1b = { recent: 12, last_year: 2026, categories: [] };

  it("adds pay, flags and work model where they were missing", () => {
    const updates = mpcSearchJobFactUpdates(new Map([["j1", have()]]), [
      { warehouse_job_id: "j1", work_model: "hybrid", job_terms: { pay, flags: ["no_sponsorship"] } },
    ]);
    assert.deepEqual(updates, [{ warehouse_job_id: "j1", work_model: "hybrid", job_terms: { pay, flags: ["no_sponsorship"] } }]);
  });

  it("keeps the H-1B record and perks already stored while adding pay", () => {
    const stored = have({ pay: null, flags: [], perks: ["relocation"], h1b });
    const [update] = mpcSearchJobFactUpdates(new Map([["j1", stored]]), [
      { warehouse_job_id: "j1", work_model: "", job_terms: { pay, flags: [], perks: ["sponsors"] } },
    ]);
    assert.deepEqual(update!.job_terms, { pay, flags: [], perks: ["relocation"], h1b });
  });

  it("never overwrites or blanks what's stored, and skips jobs not stored before", () => {
    const stored = new Map([
      ["full", have({ pay, flags: ["clearance"], h1b }, "onsite")],
      ["partial", have({ pay, flags: [] })],
    ]);
    const updates = mpcSearchJobFactUpdates(stored, [
      { warehouse_job_id: "full", work_model: "remote", job_terms: { pay: { ...pay, min: 1 }, flags: ["no_sponsorship"] } },
      { warehouse_job_id: "partial", work_model: "", job_terms: { pay: null, flags: [] } },
      { warehouse_job_id: "new", work_model: "remote", job_terms: { pay, flags: [] } },
    ]);
    assert.deepEqual(updates, []);
  });
});
