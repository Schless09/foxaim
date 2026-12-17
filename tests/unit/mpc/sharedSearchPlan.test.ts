import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  mpcSearchJobSizeUpdates,
  handyJobsQueryPath,
  handyRowToWarehouseRow,
  jobInCountry,
  jobWithinCircle,
  jobZipsOutsideCircle,
  readWarehouseLocations,
  mpcSearchJobIdsToDrop,
  mpcSearchJobInTargetWindow,
  mpcSearchJobIsLive,
  mpcSearchTitleTerm,
  mpcSearchWindowComplete,
  searchJobInsert,
  sharedSearchInsertFromSpec,
  sharedSearchSpecFromRow,
  sharedSearchWarehouseRequest,
  titleLooksLikeAgencyRequisition,
  type MpcSharedSearchRow,
} from "@/lib/mpc/sharedSearchPlan";
import type { MpcSharedSearchSpec } from "@/lib/mpc/sharedSearchKey";

const now = new Date("2026-11-04T12:00:00Z");

function row(overrides: Partial<MpcSharedSearchRow> = {}): MpcSharedSearchRow {
  return {
    id: "s1",
    workspace_id: "u1",
    search_key: "family:sales_ae|ic|remote:US",
    role_kind: "family",
    role_family: "sales_ae",
    role_title: "",
    role_track: "ic",
    market_kind: "remote",
    market_country: "US",
    metro_id: "",
    metro_label: "",
    status: "active",
    last_run_at: null,
    last_run_status: "",
    last_run_error: "",
    last_run_jobs: 0,
    created_at: "",
    updated_at: "",
    ...overrides,
  };
}

describe("shared search rows", () => {
  it("round-trip a spec through the stored row", () => {
    const spec: MpcSharedSearchSpec = {
      key: "family:sales_ae|ic|metro:US:nyc_core",
      role: { kind: "family", role_family: "sales_ae" },
      track: "ic",
      market: { kind: "metro", country: "US", metro_id: "nyc_core", label: "New York" },
    };
    const insert = sharedSearchInsertFromSpec("u1", spec);
    assert.deepEqual(sharedSearchSpecFromRow(insert), spec);
  });
});

describe("sharedSearchWarehouseRequest", () => {
  it("every run looks back 50 days, including after a last run", () => {
    assert.equal(sharedSearchWarehouseRequest(row(), now).posted_after, "2026-09-15T12:00:00.000Z");
    const later = sharedSearchWarehouseRequest(row({ last_run_at: "2026-11-03T12:00:00Z" }), now);
    assert.equal(later.posted_after, "2026-09-15T12:00:00.000Z");
    const paused = sharedSearchWarehouseRequest(row({ last_run_at: "2026-10-10T12:00:00Z" }), now);
    assert.equal(paused.posted_after, "2026-09-15T12:00:00.000Z");
  });

  it("expands the software umbrella and uses the preset circle for metros", () => {
    const req = sharedSearchWarehouseRequest(
      row({ role_family: "software_general", market_kind: "metro", metro_id: "nyc_core", metro_label: "New York" }),
      now
    );
    assert.deepEqual(req.families.sort(), ["software_backend", "software_frontend", "software_general"]);
    assert.ok(req.circle && req.circle.radius_miles > 0);
  });

  it("leadership searches match the role's subject in executive titles", () => {
    assert.equal(mpcSearchTitleTerm("VP of Sales"), "sales");
    assert.equal(mpcSearchTitleTerm("Head of Revenue Operations"), "revenue operations");
    const req = sharedSearchWarehouseRequest(row({ role_kind: "title", role_family: "", role_title: "VP of Sales", role_track: "executive" }), now);
    assert.deepEqual(req.families, ["unknown"]);
    const path = handyJobsQueryPath(req, null);
    assert.match(path, /^\/rest\/v1\/handy_jobs\?/);
    assert.match(path, /role_track=eq\.executive/);
    assert.match(path, /title=ilike\.\*sales\*/);
    assert.match(path, /is_remote=is\.true/);
  });
});

describe("job-board (handy_jobs) reads", () => {
  it("metro searches box the circle and keep family, track and the posted window", () => {
    const req = sharedSearchWarehouseRequest(
      row({ role_family: "software_general", market_kind: "metro", metro_id: "chicago", metro_label: "Chicago" }),
      now
    );
    const path = decodeURIComponent(handyJobsQueryPath(req, { lat: 41.8781, lng: -87.6298, radius_miles: 40 }));
    assert.match(path, /^\/rest\/v1\/handy_jobs\?/);
    // handy_jobs is the only source, so rows jobo_jobs also has must not be skipped.
    assert.doesNotMatch(path, /suppressed_by_jobo_at/);
    assert.match(path, /order=date_posted\.desc\.nullslast,first_seen_at\.desc,id\.desc/);
    assert.doesNotMatch(path, /offset=/);
    assert.match(handyJobsQueryPath(req, { lat: 41.8781, lng: -87.6298, radius_miles: 40 }, 1000), /&offset=1000$/);
    assert.match(path, /role_family=in\.\("software_general","software_backend","software_frontend"\)/);
    assert.match(path, /role_track=eq\.ic/);
    assert.match(path, /or=\(date_posted\.gte\.2026-09-15T12:00:00\.000Z,and\(date_posted\.is\.null,first_seen_at\.gte\.2026-09-15T12:00:00\.000Z\)\)/);
    assert.match(path, /latitude=gte\.41\.29\d+&latitude=lte\.42\.45\d+/);
    assert.match(path, /longitude=gte\.-88\.4\d+&longitude=lte\.-86\.8\d+/);
    assert.doesNotMatch(path, /is_remote=/);
  });

  it("remote searches read remote board rows", () => {
    const path = handyJobsQueryPath(sharedSearchWarehouseRequest(row(), now), null);
    assert.match(path, /is_remote=is\.true/);
    assert.doesNotMatch(path, /latitude=/);
  });

  it("maps a board row to the main table's shape with a prefixed id", () => {
    const mapped = handyRowToWarehouseRow({
      id: "abc",
      title: "Senior Software Engineer (Backend)",
      company_name: "Uber Freight",
      company_domain: "uberfreight.com",
      location: "Chicago, IL 60607, United States",
      is_remote: null,
      listing_url: "https://boards.greenhouse.io/uberfreight/jobs/1",
      date_posted: null,
      first_seen_at: "2026-10-30T00:00:00Z",
      latitude: 41.88,
      longitude: -87.64,
    });
    assert.equal(mapped.id, "handy:abc");
    assert.equal(mapped.workplace_type, "");
    assert.equal(mapped.date_posted, "2026-10-30T00:00:00Z");
    const locations = readWarehouseLocations(mapped.locations);
    assert.equal(locations[0].city, "Chicago, IL 60607");
    assert.equal(locations[0].zip, "60607");
    assert.equal(jobWithinCircle(locations, { lat: 41.8781, lng: -87.6298, radius_miles: 40 }), true);
    const insert = searchJobInsert(row(), mapped, undefined);
    assert.equal(insert.location_label, "Chicago, IL 60607");
    assert.equal(insert.company_domain, "uberfreight.com");
    assert.equal(handyRowToWarehouseRow({ id: "r", is_remote: true }).workplace_type, "Remote");
  });
});

describe("warehouse row checks", () => {
  it("drops jobs stated in another country, keeps unstated ones", () => {
    assert.equal(jobInCountry([{ country: "United States" }], "US"), true);
    assert.equal(jobInCountry([{ country: "United Kingdom" }], "US"), false);
    assert.equal(jobInCountry([], "US"), true);
    assert.equal(jobInCountry([{ country: "Spain" }], "US"), false);
  });

  it("re-checks mis-pinned cities against the metro circle", () => {
    const nyc = { lat: 40.7128, lng: -74.006, radius_miles: 30 };
    assert.equal(jobWithinCircle([{ city: "Manhattan", region: "Kansas", latitude: 39.18, longitude: -96.57 }], nyc), false);
    assert.equal(jobWithinCircle([{ city: "Brooklyn", latitude: 40.68, longitude: -73.94 }], nyc), true);
    assert.equal(jobWithinCircle([{ city: "New York" }], nyc), true);
  });

  it("reads the posting's zip and drops a job whose zip is far outside the circle", () => {
    const nyc = { lat: 40.7549, lng: -73.984, radius_miles: 18 };
    const [middletown] = readWarehouseLocations([
      { city: "Middletown", region: "New York", latitude: 40.8397, longitude: -73.8317, location: "Middletown, NY, 10940" },
    ]);
    assert.equal(middletown?.zip, "10940");
    const [queens] = readWarehouseLocations([
      { city: "New York", location: "18901 Linden Boulevard, Saint Albans, New York 11412, United States" },
    ]);
    assert.equal(queens?.zip, "11412");
    assert.equal(readWarehouseLocations([{ city: "New York", location: "New York Office" }])[0]?.zip, null);
    const [deerfield] = readWarehouseLocations([
      { city: "Deerfield", region: "Illinois", location: "106 WILMOT RD,DEERFIELD,IL,60015-05123-01106-2" },
    ]);
    assert.notEqual(deerfield?.zip, "01106");
    assert.equal(readWarehouseLocations([{ location: "Newark, NJ 07102-1234" }])[0]?.zip, "07102");

    assert.equal(jobWithinCircle([middletown!], nyc), true);
    const pins = new Map([
      ["10940", { lat: 41.448, lng: -74.4319, region: "New York" }],
      ["10701", { lat: 40.9432, lng: -73.8819, region: "New York" }],
      ["01106", { lat: 42.0509, lng: -72.5618, region: "Massachusetts" }],
    ]);
    const at = (zip: string, region = "New York") => ({ region, zip });
    assert.equal(jobZipsOutsideCircle([at("10940")], pins, nyc), true);
    assert.equal(jobZipsOutsideCircle([at("10701")], pins, nyc), false);
    assert.equal(jobZipsOutsideCircle([at("10940"), at("10701")], pins, nyc), false);
    assert.equal(jobZipsOutsideCircle([at("10940"), at("99999")], pins, nyc), false);
    assert.equal(jobZipsOutsideCircle([at("01106", "Illinois")], pins, nyc), false);
    assert.equal(jobZipsOutsideCircle([{ zip: "10940" }], pins, nyc), false);
    assert.equal(jobZipsOutsideCircle([], pins, nyc), false);
  });

  it("keeps jobs inside the 50-day window and drops the rest", () => {
    assert.equal(mpcSearchJobIsLive({ date_posted: "2026-09-15T12:00:00Z" }, now), true);
    assert.equal(mpcSearchJobIsLive({ date_posted: "2026-09-15T11:59:59Z" }, now), false);
    assert.equal(mpcSearchJobIsLive({ date_posted: null, first_seen_at: "2026-10-20T00:00:00Z" }, now), true);
    assert.equal(mpcSearchJobIsLive({ date_posted: null, first_seen_at: "2026-09-01T00:00:00Z" }, now), false);
  });

  it("targets roles open 21 to 50 days", () => {
    assert.equal(mpcSearchJobInTargetWindow({ date_posted: "2026-10-25T12:00:00Z" }, now), false); // 10 days
    assert.equal(mpcSearchJobInTargetWindow({ date_posted: "2026-10-14T12:00:00Z" }, now), true); // 21 days
    assert.equal(mpcSearchJobInTargetWindow({ date_posted: "2026-09-20T12:00:00Z" }, now), true); // 45 days
    assert.equal(mpcSearchJobInTargetWindow({ date_posted: "2026-09-10T12:00:00Z" }, now), false); // 55 days
    assert.equal(mpcSearchJobInTargetWindow({ date_posted: null }, now), false);
  });

  it("drops stale stored jobs, and gone-from-board jobs when the window was complete", () => {
    const stored = [
      { id: "live", warehouse_job_id: "w-live", date_posted: "2026-11-01T00:00:00Z", first_seen_at: "2026-11-01T00:00:00Z" },
      { id: "gone", warehouse_job_id: "w-gone", date_posted: "2026-10-20T00:00:00Z", first_seen_at: "2026-10-20T00:00:00Z" },
      { id: "old", warehouse_job_id: "w-old", date_posted: "2026-09-01T00:00:00Z", first_seen_at: "2026-09-01T00:00:00Z" },
    ];
    assert.deepEqual(mpcSearchJobIdsToDrop(stored, ["w-live"], now).sort(), ["gone", "old"]);
    assert.deepEqual(mpcSearchJobIdsToDrop(stored, null, now), ["old"]);
    // Complete when the last page read came back short; a full last page means rows were left.
    assert.equal(mpcSearchWindowComplete(256), true);
    assert.equal(mpcSearchWindowComplete(0), true);
    assert.equal(mpcSearchWindowComplete(500), false);
  });

  it("spots staffing-firm requisition titles", () => {
    assert.equal(titleLooksLikeAgencyRequisition("(1119604) Lead Software Engineer"), true);
    assert.equal(titleLooksLikeAgencyRequisition("[REQ# 123456] Data Engineer"), true);
    assert.equal(titleLooksLikeAgencyRequisition("Software Engineer (Java, Backend)"), false);
    assert.equal(titleLooksLikeAgencyRequisition("2026 Summer Intern"), false);
  });

  it("maps a warehouse job + company to the stored row", () => {
    const insert = searchJobInsert(
      { id: "s1", workspace_id: "u1" },
      {
        id: "j1",
        title: " Account Executive ",
        company_id: "c1",
        company_name: "Acme",
        company_domain: "https://www.Acme.com/careers",
        workplace_type: "Remote",
        locations: [{ city: "Austin", region: "Texas", country: "United States" }],
        date_posted: "2026-11-01T00:00:00Z",
      },
      { id: "c1", industries: ["Software Development"], company_size: "51-200" }
    );
    assert.equal(insert.title, "Account Executive");
    assert.equal(insert.company_domain, "acme.com");
    assert.equal(insert.work_model, "remote");
    assert.equal(insert.location_label, "Remote · Austin, Texas");
    assert.deepEqual(insert.industries, ["Software Development"]);
  });
});

describe("mpcSearchJobSizeUpdates", () => {
  it("corrects stored sizes the latest run reads differently, grouped by new size; untouched jobs stay", () => {
    const updates = mpcSearchJobSizeUpdates(
      [
        { warehouse_job_id: "hp-1", company_size: "1-10" },
        { warehouse_job_id: "hp-2", company_size: "1-10" },
        { warehouse_job_id: "same", company_size: "51-200" },
        { warehouse_job_id: "known", company_size: "11-50" },
        { warehouse_job_id: "gone", company_size: "1-10" },
      ],
      [
        { warehouse_job_id: "hp-1", company_size: "10001+" },
        { warehouse_job_id: "hp-2", company_size: "10001+" },
        { warehouse_job_id: "same", company_size: "51-200" },
        { warehouse_job_id: "known", company_size: "" },
      ]
    );
    // A blank fresh size (records disagree) clears a stale one: a stub size mustn't linger.
    assert.deepEqual([...updates], [["10001+", ["hp-1", "hp-2"]], ["", ["known"]]]);
  });
});
