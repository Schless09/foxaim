import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  mpcAnnualFloor,
  mpcAnnualPay,
  mpcH1bHistory,
  mpcJobFlags,
  mpcJobPerks,
  mpcJobTermsFromHandy,
  mpcJobTermsFromJobo,
  mpcPayFromHandy,
  mpcPayFromJobo,
  mpcPayFromText,
  mpcWithH1b,
  readMpcJobTerms,
} from "@/lib/mpc/jobTerms";

describe("job pay", () => {
  it("reads the main table's compensation and annualises it", () => {
    const band = mpcPayFromJobo({ min: 60, max: 75, period: "hourly", currency: "USD" });
    assert.deepEqual(band, { min: 60, max: 75, currency: "USD", period: "hour" });
    assert.deepEqual(mpcAnnualPay(band), { min: 124800, max: 156000, currency: "USD" });
    assert.equal(mpcPayFromJobo({ min: null, max: null, period: null, currency: null }), null);
  });

  it("infers a missing period only when the amount makes it obvious", () => {
    assert.equal(mpcPayFromHandy({ salary_min: 150000, salary_max: 190000 })?.period, "year");
    assert.equal(mpcPayFromHandy({ salary_min: 22, salary_max: 24 })?.period, "hour");
    const unclear = mpcPayFromHandy({ salary_min: 4000, salary_max: 5000 });
    assert.equal(unclear?.period, "");
    assert.equal(mpcAnnualPay(unclear), null);
  });

  it("finds a posted band in the description", () => {
    assert.deepEqual(mpcPayFromText("The base salary range for this role is $150,000 - $180,000 USD."), {
      min: 150000,
      max: 180000,
      currency: "USD",
      period: "year",
    });
    assert.deepEqual(mpcPayFromText("Pay: $150K–$190K plus equity"), { min: 150000, max: 190000, currency: "USD", period: "year" });
    assert.deepEqual(mpcPayFromText("$150-180k base"), { min: 150000, max: 180000, currency: "USD", period: "year" });
    assert.deepEqual(mpcPayFromText("Earn $65 - $75 per hour"), { min: 65, max: 75, currency: "USD", period: "hour" });
    assert.equal(mpcPayFromText("CAD $120,000 - $140,000")?.currency, "CAD");
  });

  it("ignores funding and revenue figures", () => {
    assert.equal(mpcPayFromText("We raised $20 - $30 million from top investors"), null);
    assert.equal(mpcPayFromText("Grew from $10M - $50M ARR"), null);
    assert.equal(mpcPayFromText("No numbers here"), null);
  });

  it("annualises the candidate's floor", () => {
    assert.deepEqual(mpcAnnualFloor({ amount: 150000, currency: "USD", period: "year" }), { amount: 150000, currency: "USD" });
    assert.deepEqual(mpcAnnualFloor({ amount: 80, currency: "usd", period: "hour" }), { amount: 166400, currency: "USD" });
    assert.equal(mpcAnnualFloor(null), null);
  });
});

describe("right-to-work flags", () => {
  it("spots no sponsorship in the common wordings", () => {
    for (const text of [
      "We are unable to sponsor visas for this role.",
      "Applicants must be authorized to work in the US without the need for current or future sponsorship.",
      "Visa sponsorship is not available.",
      "We do not currently offer sponsorship.",
    ]) {
      assert.deepEqual(mpcJobFlags({ text }), ["no_sponsorship"], text);
    }
  });

  it("reads a UK right-to-work requirement as no sponsorship", () => {
    for (const text of [
      "Candidates must have the right to work in the UK.",
      "You must already hold the right to work in the United Kingdom.",
      "Right to work in the UK is required.",
    ]) {
      assert.deepEqual(mpcJobFlags({ text }), ["no_sponsorship"], text);
    }
  });

  it("leaves sponsorship-friendly and silent jobs alone", () => {
    assert.deepEqual(mpcJobFlags({ text: "H-1B visa sponsorship is available for this role." }), []);
    assert.deepEqual(mpcJobFlags({ text: "Build distributed systems with a great team." }), []);
  });

  it("spots citizenship and clearance", () => {
    assert.deepEqual(mpcJobFlags({ text: "Must be a U.S. citizen." }), ["citizenship"]);
    assert.deepEqual(mpcJobFlags({ text: "Active TS/SCI clearance required." }), ["clearance"]);
    assert.deepEqual(mpcJobFlags({ text: "", clearanceRequired: true }), ["clearance"]);
  });

  it("reads the main table's structured sections when the description is empty", () => {
    const terms = mpcJobTermsFromJobo({
      description: "",
      compensation: { min: null, max: null, period: null, currency: null },
      summary: "Build payment rails.",
      qualifications: { required: ["5+ years of Go", "Must be a U.S. citizen"] },
      responsibilities: ["Own the ledger. Pay range $180,000 - $220,000."],
      is_clearance_required: null,
    });
    assert.deepEqual(terms.flags, ["citizenship"]);
    assert.deepEqual(terms.pay, { min: 180000, max: 220000, currency: "USD", period: "year" });
  });

  it("reads job-board pay from escaped HTML", () => {
    const terms = mpcJobTermsFromHandy({
      description: "&lt;p&gt;The US base salary range is $160,000&amp;mdash;$200,000 USD&lt;/p&gt;",
    });
    assert.equal(terms.pay?.max, 200000);
    assert.deepEqual(mpcJobTermsFromHandy({ salary_min: 22, salary_max: 24 }).pay?.period, "hour");
  });

  it("reads what the posting offers, and nothing from silence", () => {
    assert.deepEqual(mpcJobPerks("H-1B visa sponsorship is available for this role."), ["sponsors"]);
    assert.deepEqual(mpcJobPerks("We offer visa sponsorship and a relocation package."), ["sponsors", "relocation"]);
    assert.deepEqual(mpcJobPerks("We are happy to sponsor the right person."), ["sponsors"]);
    assert.deepEqual(mpcJobPerks("We do not offer visa sponsorship."), [], "a refusal is not an offer");
    assert.deepEqual(mpcJobPerks("We are not willing to sponsor."), []);
    assert.deepEqual(mpcJobPerks("Relocation assistance is not available."), []);
    assert.deepEqual(mpcJobPerks("No relocation support offered."), []);
    assert.deepEqual(mpcJobPerks("Build distributed systems with a great team."), []);
  });

  it("puts perks on the terms only when there are some", () => {
    const terms = mpcJobTermsFromHandy({ description: "Relocation assistance provided." });
    assert.deepEqual(terms.perks, ["relocation"]);
    assert.equal("perks" in mpcJobTermsFromHandy({ description: "Great team." }), false);
  });

  it("sums H-1B filings this year and last; no array is unknown, an empty one is none on record", () => {
    const now = new Date("2026-11-19T00:00:00Z");
    const history = mpcH1bHistory(
      [
        { year: "2026", count: 81 },
        { year: "2025", count: 105 },
        { year: "2024", count: 13 },
      ],
      [
        { title: "Engineering and Development", count: 24 },
        { title: "Customer Service and Support", count: 146 },
      ],
      now
    );
    assert.deepEqual(history, {
      recent: 186,
      last_year: 2026,
      categories: [
        { title: "Customer Service and Support", count: 146 },
        { title: "Engineering and Development", count: 24 },
      ],
    });
    assert.deepEqual(mpcH1bHistory([{ year: "2019", count: 3 }], [], now), { recent: 0, last_year: 2019, categories: [] });
    assert.deepEqual(mpcH1bHistory([], [], now), { recent: 0, last_year: null, categories: [] });
    assert.equal(mpcH1bHistory(undefined, undefined, now), null);
    assert.equal(mpcH1bHistory(null, null, now), null);
  });

  it("adds H-1B history only when it's known", () => {
    const base = { pay: null, flags: [] };
    assert.deepEqual(mpcWithH1b(base, null), base);
    assert.deepEqual(mpcWithH1b(base, { recent: 0, last_year: null, categories: [] }).h1b, {
      recent: 0,
      last_year: null,
      categories: [],
    });
  });

  it("reads stored perks and H-1B history back", () => {
    const stored = {
      pay: null,
      flags: [],
      perks: ["sponsors", "odd"],
      h1b: { recent: 12, last_year: 2026, categories: [{ title: "Sales", count: 4 }, { title: "", count: 2 }] },
    };
    assert.deepEqual(readMpcJobTerms(stored), {
      pay: null,
      flags: [],
      perks: ["sponsors"],
      h1b: { recent: 12, last_year: 2026, categories: [{ title: "Sales", count: 4 }] },
    });
    assert.equal("h1b" in readMpcJobTerms({ pay: null, flags: [], h1b: { recent: "x" } }), false);
  });

  it("reads stored terms back, dropping anything unknown", () => {
    assert.deepEqual(readMpcJobTerms({ pay: { min: 1, max: 2, currency: "usd", period: "hour" }, flags: ["citizenship", "odd"] }), {
      pay: { min: 1, max: 2, currency: "USD", period: "hour" },
      flags: ["citizenship"],
    });
    assert.deepEqual(readMpcJobTerms(null), { pay: null, flags: [] });
  });
});
