import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  MPC_STALE_AFTER_DAYS,
  isMpcCandidateStatus,
  mpcCandidateIsLooking,
  mpcFreshness,
  mpcFreshnessWeight,
} from "@/lib/mpc/freshness";

const now = new Date("2026-11-20T12:00:00Z");

describe("mpcFreshness", () => {
  it("counts days since the last confirmation", () => {
    const f = mpcFreshness(
      { status: "active", last_confirmed_at: "2026-11-17T09:00:00Z", created_at: "2026-10-01T00:00:00Z" },
      now
    );
    assert.equal(f.days, 3);
    assert.equal(f.stale, false);
    assert.equal(f.label, "Confirmed 3 days ago");
  });

  it("falls back to when the candidate was added", () => {
    const f = mpcFreshness({ status: "active", last_confirmed_at: null, created_at: "2026-11-20T08:00:00Z" }, now);
    assert.equal(f.confirmed_at, "2026-11-20T08:00:00Z");
    assert.equal(f.label, "Confirmed today");
  });

  it(`flags a looking candidate after ${MPC_STALE_AFTER_DAYS} days`, () => {
    const f = mpcFreshness({ status: "active", last_confirmed_at: "2026-11-06T12:00:00Z", created_at: "" }, now);
    assert.equal(f.days, 14);
    assert.equal(f.stale, true);
    assert.equal(f.label, "Not confirmed in 14 days");
    assert.equal(
      mpcFreshness({ status: "active", last_confirmed_at: "2026-11-07T12:00:00Z", created_at: "" }, now).stale,
      false
    );
  });

  it("never flags someone who isn't looking", () => {
    for (const status of ["off_market", "placed", "withdrawn", "archived"]) {
      assert.equal(
        mpcFreshness({ status, last_confirmed_at: "2026-01-01T00:00:00Z", created_at: "" }, now).stale,
        false
      );
    }
  });

  it("treats a bad date as today rather than stale", () => {
    const f = mpcFreshness({ status: "active", last_confirmed_at: "not a date", created_at: "" }, now);
    assert.equal(f.days, 0);
    assert.equal(f.stale, false);
  });
});

describe("mpcFreshnessWeight", () => {
  it("is full until the check-in is due, then fades to 0.7 at 60 days", () => {
    assert.equal(mpcFreshnessWeight(0), 1);
    assert.equal(mpcFreshnessWeight(14), 1);
    assert.ok(mpcFreshnessWeight(30) < 1 && mpcFreshnessWeight(30) > 0.7);
    assert.equal(mpcFreshnessWeight(60), 0.7);
    assert.equal(mpcFreshnessWeight(400), 0.7);
  });
});

describe("candidate status", () => {
  it("only looking candidates match", () => {
    assert.equal(mpcCandidateIsLooking("active"), true);
    assert.equal(mpcCandidateIsLooking("off_market"), false);
    assert.equal(mpcCandidateIsLooking("placed"), false);
  });

  it("accepts known statuses only", () => {
    assert.equal(isMpcCandidateStatus("off_market"), true);
    assert.equal(isMpcCandidateStatus("hired"), false);
    assert.equal(isMpcCandidateStatus(undefined), false);
  });
});
