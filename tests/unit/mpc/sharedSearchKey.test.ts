import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { normalizeMpcCandidateProfile } from "@/lib/mpc/candidateProfile";
import {
  mpcNoSearchNote,
  mpcSearchCovers,
  mpcSearchMarkets,
  mpcSearchRoles,
  mpcSharedSearchSpecs,
  type MpcSharedSearchSpec,
} from "@/lib/mpc/sharedSearchKey";

/** These cover the remote path too; the product default (remote off) has its own test. */
const REMOTE_ON = { remoteSearch: true };
const known = (value: unknown, source = "transcript") => ({ value, state: "known", evidence: "quote", source });

function keys(specs: MpcSharedSearchSpec[]): string[] {
  return specs.map((spec) => spec.key);
}

describe("mpcSharedSearchSpecs", () => {
  it("keys by role family × track × metro, without level", () => {
    const senior = normalizeMpcCandidateProfile({
      level: known("senior"),
      wants: {
        roles: known(["Senior Account Executive"]),
        locations: known(["New York, NY"]),
        work_model: known(["hybrid"]),
      },
    });
    const staff = normalizeMpcCandidateProfile({
      level: known("staff"),
      wants: { roles: known(["Enterprise AE"]), locations: known(["NYC"]), work_model: known(["onsite"]) },
    });
    assert.deepEqual(keys(mpcSharedSearchSpecs(senior, "", REMOTE_ON)), ["family:sales_ae|ic|metro:US:nyc_core"]);
    assert.deepEqual(keys(mpcSharedSearchSpecs(staff, "", REMOTE_ON)), keys(mpcSharedSearchSpecs(senior, "", REMOTE_ON)));
  });

  it("splits IC and manager targets into their own tracks", () => {
    const profile = normalizeMpcCandidateProfile({
      wants: { roles: known(["Account Executive", "Sales Manager"]), work_model: known(["remote"]) },
    });
    assert.deepEqual(keys(mpcSharedSearchSpecs(profile, "", REMOTE_ON)), [
      "family:sales_ae|ic|remote:US",
      "family:sales_ae|manager|remote:US",
    ]);
  });

  it("searches leadership titles the taxonomy can't place by title", () => {
    const profile = normalizeMpcCandidateProfile({
      wants: { roles: known(["VP of Sales"]), work_model: known(["remote"]) },
    });
    const [spec] = mpcSharedSearchSpecs(profile, "", REMOTE_ON);
    assert.equal(spec?.key, "title:vp-sales|executive|remote:US");
    assert.deepEqual(spec?.role, { kind: "title", title: "VP of Sales" });
  });

  it("falls back to current title and level when no target role is stated", () => {
    const profile = normalizeMpcCandidateProfile({
      current_title: "Senior Software Engineer",
      level: known("senior", "resume"),
      location: known("London, UK", "resume"),
      wants: { work_model: known(["onsite"]) },
    });
    assert.deepEqual(keys(mpcSharedSearchSpecs(profile, "", REMOTE_ON)), ["family:software_general|ic|metro:GB:london"]);
  });

  it("adds the manager track for a player-coach only when no target role is stated", () => {
    const inferred = normalizeMpcCandidateProfile({
      current_title: "Backend Engineer",
      scope: known("player_coach"),
      wants: { work_model: known(["remote"]) },
    });
    assert.deepEqual(keys(mpcSharedSearchSpecs(inferred, "", REMOTE_ON)), [
      "family:software_backend|ic|remote:US",
      "family:software_backend|manager|remote:US",
    ]);
    const stated = normalizeMpcCandidateProfile({
      scope: known("player_coach"),
      wants: { roles: known(["Backend Engineer"]), work_model: known(["remote"]) },
    });
    assert.deepEqual(keys(mpcSharedSearchSpecs(stated, "", REMOTE_ON)), ["family:software_backend|ic|remote:US"]);
  });

  it("drops a search another one in the list already covers", () => {
    const profile = normalizeMpcCandidateProfile({
      wants: { roles: known(["Senior Software Engineer", "Backend Engineer"]), work_model: known(["remote"]) },
    });
    assert.deepEqual(keys(mpcSharedSearchSpecs(profile, "", REMOTE_ON)), ["family:software_general|ic|remote:US"]);
  });

  it("returns nothing for a profile with no usable role", () => {
    assert.deepEqual(mpcSharedSearchSpecs(null, "", REMOTE_ON), []);
    assert.deepEqual(mpcSharedSearchSpecs(normalizeMpcCandidateProfile({}), "", REMOTE_ON), []);
  });
});

describe("mpcSearchMarkets", () => {
  it("searches only metros while remote search is off, as Monitor Jobs does", () => {
    const remoteOnly = normalizeMpcCandidateProfile({
      location: known("Austin, TX", "resume"),
      wants: { work_model: known(["remote"]) },
    });
    assert.deepEqual(mpcSearchMarkets(remoteOnly).map((m) => m.kind), ["metro"], "remote-only candidates still get roles near them");
    const open = normalizeMpcCandidateProfile({ location: known("San Francisco, CA", "resume") });
    assert.deepEqual(mpcSearchMarkets(open).map((m) => m.kind), ["metro"]);
    const nowhere = normalizeMpcCandidateProfile({ wants: { work_model: known(["onsite"]) } });
    assert.deepEqual(mpcSearchMarkets(nowhere), [], "no place and no remote: nothing to search");
  });

  it("unknown work model is open to both their metro and remote", () => {
    const profile = normalizeMpcCandidateProfile({ location: known("San Francisco, CA", "resume") });
    assert.deepEqual(
      mpcSearchMarkets(profile, REMOTE_ON).map((m) => `${m.kind}:${m.country}`),
      ["metro:US", "remote:US"]
    );
  });

  it("known remote-only skips metros; no place at all searches remote in country", () => {
    const remote = normalizeMpcCandidateProfile({
      location: known("Austin, TX", "resume"),
      wants: { work_model: known(["remote"]) },
    });
    assert.deepEqual(mpcSearchMarkets(remote, REMOTE_ON), [{ kind: "remote", country: "US" }]);
    const nowhere = normalizeMpcCandidateProfile({ wants: { work_model: known(["onsite"]) } });
    assert.deepEqual(mpcSearchMarkets(nowhere, REMOTE_ON), [{ kind: "remote", country: "US" }]);
  });

  it("never searches a country as a metro (\"US\" was a 30-mile circle in Kansas)", () => {
    for (const country of ["US", "USA", "United States", "U.S.", "UK"]) {
      const profile = normalizeMpcCandidateProfile({
        location: known("Washington, DC", "resume"),
        wants: { locations: known([country]), work_model: known(["remote"]) },
      });
      const markets = mpcSearchMarkets(profile);
      assert.ok(markets.every((m) => m.kind !== "metro" || !m.metro_id.startsWith("place-u")), `${country}: ${JSON.stringify(markets)}`);
      // Remote search off: falls back to where they live, like no location want at all.
      assert.deepEqual(markets.map((m) => m.kind === "metro" ? m.label : m.kind), ["Washington DC"], country);
    }
    const alsoACity = normalizeMpcCandidateProfile({
      location: known("Washington, DC", "resume"),
      wants: { locations: known(["US", "Austin, TX"]), work_model: known(["hybrid"]) },
    });
    assert.deepEqual(mpcSearchMarkets(alsoACity).map((m) => (m.kind === "metro" ? m.label : m.kind)), ["Austin"]);
    const countryOnly = normalizeMpcCandidateProfile({ wants: { locations: known(["United States"]), work_model: known(["remote"]) } });
    assert.deepEqual(mpcSearchMarkets(countryOnly), [], "no metro and remote off: nothing, not a fake one");
    assert.deepEqual(mpcSearchMarkets(countryOnly, REMOTE_ON), [{ kind: "remote", country: "US" }]);
    const withRole = normalizeMpcCandidateProfile({
      wants: { roles: known(["Platform Engineer"]), locations: known(["US"]), work_model: known(["remote"]) },
      location: known("US (remote preferred)"),
    });
    assert.match(mpcNoSearchNote(withRole), /remote roles aren't searched yet/);
    assert.match(mpcNoSearchNote(countryOnly), /doesn't say which roles/);
  });

  it("keeps unmatched places as their own metro", () => {
    const profile = normalizeMpcCandidateProfile({
      wants: { locations: known(["Boise, ID"]), work_model: known(["onsite"]) },
    });
    const [market] = mpcSearchMarkets(profile, REMOTE_ON);
    assert.equal(market?.kind, "metro");
  });
});

describe("mpcSearchRoles", () => {
  it("dedupes titles that land on the same family and track", () => {
    const profile = normalizeMpcCandidateProfile({
      wants: { roles: known(["Account Executive", "Senior Account Executive", "Enterprise AE"]) },
    });
    assert.equal(mpcSearchRoles(profile).length, 1);
  });
});

describe("mpcSearchCovers", () => {
  const remote = { kind: "remote" as const, country: "US" as const };
  it("a Software Engineer search covers a Backend Engineer candidate", () => {
    assert.equal(
      mpcSearchCovers(
        { role: { kind: "family", role_family: "software_general" }, track: "ic", market: remote },
        { role: { kind: "family", role_family: "software_backend" }, track: "ic", market: remote }
      ),
      true
    );
  });

  it("never covers across track, market or a narrower family", () => {
    const general = { kind: "family" as const, role_family: "software_general" as const };
    const backend = { kind: "family" as const, role_family: "software_backend" as const };
    const nyc = { kind: "metro" as const, country: "US" as const, metro_id: "nyc_boroughs", label: "NYC" };
    assert.equal(mpcSearchCovers({ role: general, track: "manager", market: remote }, { role: backend, track: "ic", market: remote }), false);
    assert.equal(mpcSearchCovers({ role: general, track: "ic", market: nyc }, { role: backend, track: "ic", market: remote }), false);
    assert.equal(mpcSearchCovers({ role: backend, track: "ic", market: remote }, { role: general, track: "ic", market: remote }), false);
  });
});
