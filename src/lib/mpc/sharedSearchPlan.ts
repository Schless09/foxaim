import { US_METRO_PRESET_BY_ID } from "@/lib/mpc/shared/us-metro-presets";
import { expandWatchRoleFamilies } from "@/lib/mpc/shared/role-families";
import type { MpcJobTerms } from "@/lib/mpc/jobTerms";
import {
  mpcSearchCountryFromText,
  mpcSearchTitleKey,
  type MpcSearchCountry,
  type MpcSearchTrack,
  type MpcSharedSearchSpec,
} from "@/lib/mpc/sharedSearchKey";

/**
 * How a stored shared search turns into warehouse reads, and how warehouse rows are checked
 * and stored. Pure; the IO lives in sharedSearchRunner.ts.
 */

export type MpcSharedSearchStatus = "active" | "paused" | "archived";

export type MpcSharedSearchRow = {
  id: string;
  workspace_id: string;
  search_key: string;
  role_kind: "family" | "title";
  role_family: string;
  role_title: string;
  role_track: MpcSearchTrack;
  market_kind: "metro" | "remote";
  market_country: MpcSearchCountry;
  metro_id: string;
  metro_label: string;
  status: MpcSharedSearchStatus;
  last_run_at: string | null;
  last_run_status: string;
  last_run_error: string;
  last_run_jobs: number;
  created_at: string;
  updated_at: string;
};

export type MpcSharedSearchInsert = Pick<
  MpcSharedSearchRow,
  | "workspace_id"
  | "search_key"
  | "role_kind"
  | "role_family"
  | "role_title"
  | "role_track"
  | "market_kind"
  | "market_country"
  | "metro_id"
  | "metro_label"
>;

export function sharedSearchInsertFromSpec(workspaceId: string, spec: MpcSharedSearchSpec): MpcSharedSearchInsert {
  return {
    workspace_id: workspaceId,
    search_key: spec.key,
    role_kind: spec.role.kind,
    role_family: spec.role.kind === "family" ? spec.role.role_family : "",
    role_title: spec.role.kind === "title" ? spec.role.title : "",
    role_track: spec.track,
    market_kind: spec.market.kind,
    market_country: spec.market.country,
    metro_id: spec.market.kind === "metro" ? spec.market.metro_id : "",
    metro_label: spec.market.kind === "metro" ? spec.market.label : "",
  };
}

export function sharedSearchSpecFromRow(
  row: Pick<MpcSharedSearchRow, "search_key" | "role_kind" | "role_family" | "role_title" | "role_track" | "market_kind" | "market_country" | "metro_id" | "metro_label">
): MpcSharedSearchSpec {
  return {
    key: row.search_key,
    role:
      row.role_kind === "title"
        ? { kind: "title", title: row.role_title }
        : { kind: "family", role_family: row.role_family as never },
    track: row.role_track,
    market:
      row.market_kind === "remote"
        ? { kind: "remote", country: row.market_country }
        : { kind: "metro", country: row.market_country, metro_id: row.metro_id, label: row.metro_label },
  };
}

const LEADERSHIP_WORDS =
  /\b(vp|svp|evp|avp|head|director|chief|officer|president|global|regional|group|managing|executive|leader|leadership)\b/g;

/** The subject of a leadership title: "VP of Sales" → "sales", "Head of Revenue Ops" → "revenue ops". */
export function mpcSearchTitleTerm(title: string): string {
  const key = mpcSearchTitleKey(title);
  const term = key.replace(LEADERSHIP_WORDS, " ").replace(/\s+/g, " ").trim();
  return term || key;
}

export type MpcGeoCircle = { lat: number; lng: number; radius_miles: number };

export type MpcWarehouseRequest = {
  market: "remote" | "metro";
  country: MpcSearchCountry;
  families: string[];
  track: MpcSearchTrack;
  /** Leadership searches match this inside the title; empty for family searches. */
  title_term: string;
  posted_after: string;
  limit: number;
  /** Metro searches: preset circle, or null when the place needs geocoding first. */
  circle: MpcGeoCircle | null;
  place_label: string;
};

/**
 * Every run re-reads active warehouse jobs posted in this window (not only rows since last_run),
 * so a paused search and a widened lookback both catch up, and jobs that left the board can be
 * dropped. 50 days: the far end of the window recruiters pitch into (MPC_TARGET_MIN_AGE_DAYS).
 */
export const MPC_SEARCH_LOOKBACK_DAYS = 50;
/**
 * Matches are roles open 21 to 50 days: long enough that the hiring manager feels the pressure
 * of an unfilled seat, not so long that it's stale. Younger jobs are stored and wait their turn.
 */
export const MPC_TARGET_MIN_AGE_DAYS = 21;
export const MPC_SEARCH_RUN_LIMIT = 500;
const MS_PER_DAY = 86_400_000;

export function mpcSearchLookbackStart(now: Date = new Date()): Date {
  return new Date(now.getTime() - MPC_SEARCH_LOOKBACK_DAYS * MS_PER_DAY);
}

export function mpcSearchJobPostedAt(job: { date_posted?: string | null; first_seen_at?: string }): number {
  return Date.parse(job.date_posted || job.first_seen_at || "");
}

/** Posted (or first seen, if the posting has no date) inside the lookback window. */
export function mpcSearchJobIsLive(
  job: { date_posted?: string | null; first_seen_at?: string },
  now: Date = new Date()
): boolean {
  const at = mpcSearchJobPostedAt(job);
  return Number.isFinite(at) && at >= mpcSearchLookbackStart(now).getTime();
}

/** Whole days since the job was posted (or first seen); NaN when unknown. */
export function mpcSearchJobAgeDays(job: { date_posted?: string | null; first_seen_at?: string }, now: Date = new Date()): number {
  return Math.floor((now.getTime() - mpcSearchJobPostedAt(job)) / MS_PER_DAY);
}

/** Open 21 to 50 days: the roles worth pitching now. */
export function mpcSearchJobInTargetWindow(job: { date_posted?: string | null; first_seen_at?: string }, now: Date = new Date()): boolean {
  return mpcSearchJobIsLive(job, now) && mpcSearchJobAgeDays(job, now) >= MPC_TARGET_MIN_AGE_DAYS;
}

/**
 * Drop jobs older than the window. When `liveWarehouseJobIds` is set (this run saw the full
 * window), also drop jobs the warehouse no longer returned as active.
 */
export function mpcSearchJobIdsToDrop(
  stored: Array<{ id: string; warehouse_job_id: string; date_posted?: string | null; first_seen_at?: string }>,
  liveWarehouseJobIds: Iterable<string> | null,
  now: Date = new Date()
): string[] {
  const live = liveWarehouseJobIds ? new Set(liveWarehouseJobIds) : null;
  return stored
    .filter((job) => !mpcSearchJobIsLive(job, now) || (live != null && !live.has(job.warehouse_job_id)))
    .map((job) => job.id);
}

/**
 * Pages of MPC_SEARCH_RUN_LIMIT read per run. A busy metro's 50 days of software roles is
 * ~1,250 board jobs (SF), so 8 pages is ample headroom; past it the run keeps the
 * newest and doesn't prune.
 */
export const MPC_SEARCH_MAX_PAGES = 8;

/** The whole window was read: the last page read came back short (not stopped by the page limit). */
export function mpcSearchWindowComplete(lastPageRows: number, limit = MPC_SEARCH_RUN_LIMIT): boolean {
  return lastPageRows < limit;
}

export function sharedSearchWarehouseRequest(row: MpcSharedSearchRow, now: Date = new Date()): MpcWarehouseRequest {
  const since = mpcSearchLookbackStart(now).getTime();
  const preset = row.market_kind === "metro" ? US_METRO_PRESET_BY_ID[row.metro_id as keyof typeof US_METRO_PRESET_BY_ID] : undefined;
  return {
    market: row.market_kind,
    country: row.market_country,
    families: row.role_kind === "family" ? expandWatchRoleFamilies([row.role_family]) : ["unknown"],
    track: row.role_track,
    title_term: row.role_kind === "title" ? mpcSearchTitleTerm(row.role_title) : "",
    posted_after: new Date(since).toISOString(),
    limit: MPC_SEARCH_RUN_LIMIT,
    circle: preset ? { lat: preset.lat, lng: preset.lng, radius_miles: preset.radius_miles } : null,
    place_label: row.metro_label,
  };
}

function postgrestIn(values: string[]): string {
  return `(${values.map((value) => `"${value.replace(/"/g, '\\"')}"`).join(",")})`;
}

/**
 * `handy_jobs` are polled straight from company job boards (Greenhouse, Ashby, Lever, ...). They
 * are the only job source for candidate matching: `jobo_jobs` only feeds which ATS boards get
 * polled. Rows `jobo_jobs` also has are marked `suppressed_by_jobo_at`; they're kept here, since
 * nothing else would return them. Ids are prefixed so older stored `jobo_jobs` ids never collide.
 */
export const MPC_HANDY_ID_PREFIX = "handy:";

const MPC_HANDY_JOB_SELECT = [
  "id",
  "title",
  "company_name",
  "company_domain",
  "location",
  "geocoded_location",
  "is_remote",
  "listing_url",
  "date_posted",
  "first_seen_at",
  "latitude",
  "longitude",
  "is_staffing",
].join(",");

export type MpcHandyJobRow = {
  id: string;
  title?: string | null;
  company_name?: string | null;
  company_domain?: string | null;
  location?: string | null;
  geocoded_location?: string | null;
  is_remote?: boolean | null;
  listing_url?: string | null;
  date_posted?: string | null;
  first_seen_at?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  is_staffing?: boolean | null;
};

/**
 * Metro searches filter on a lat/lng box around the circle (a location text match times out);
 * the runner then re-checks the circle itself. Remote searches read `is_remote` rows. One page
 * of `req.limit` rows from `offset`, newest first; `id` breaks ties so pages never overlap.
 */
export function handyJobsQueryPath(req: MpcWarehouseRequest, circle: MpcGeoCircle | null, offset = 0): string {
  const after = encodeURIComponent(req.posted_after);
  const parts = [
    `select=${MPC_HANDY_JOB_SELECT}`,
    "is_active=eq.true",
    `role_family=in.${postgrestIn(req.families)}`,
    `role_track=eq.${req.track}`,
    `or=(date_posted.gte.${after},and(date_posted.is.null,first_seen_at.gte.${after}))`,
  ];
  if (req.market === "remote") {
    parts.push("is_remote=is.true");
  } else if (circle) {
    const latSpan = circle.radius_miles / 69;
    const lngSpan = circle.radius_miles / (69 * Math.cos((circle.lat * Math.PI) / 180));
    const fixed = (value: number) => value.toFixed(4);
    parts.push(
      `latitude=gte.${fixed(circle.lat - latSpan)}`,
      `latitude=lte.${fixed(circle.lat + latSpan)}`,
      `longitude=gte.${fixed(circle.lng - lngSpan)}`,
      `longitude=lte.${fixed(circle.lng + lngSpan)}`
    );
  }
  const term = req.title_term.replace(/[^a-z0-9 ]/gi, " ").trim().replace(/\s+/g, "*");
  if (term) parts.push(`title=ilike.*${encodeURIComponent(term)}*`);
  parts.push("order=date_posted.desc.nullslast,first_seen_at.desc,id.desc", `limit=${req.limit}`);
  if (offset > 0) parts.push(`offset=${offset}`);
  return `/rest/v1/handy_jobs?${parts.join("&")}`;
}

/** A job-board row in the main table's shape. Board rows carry no workplace unless remote. */
export function handyRowToWarehouseRow(row: MpcHandyJobRow): MpcWarehouseJobRow {
  const place = String(row.location || row.geocoded_location || "")
    .split(/\|\||;/)[0]
    .replace(/,?\s*(United States|USA|US)\s*$/i, "")
    .trim();
  const lat = Number(row.latitude);
  const lng = Number(row.longitude);
  return {
    id: `${MPC_HANDY_ID_PREFIX}${row.id}`,
    title: row.title ?? "",
    company_id: "",
    company_name: row.company_name ?? "",
    company_domain: row.company_domain ?? "",
    listing_url: row.listing_url ?? "",
    workplace_type: row.is_remote === true ? "Remote" : "",
    experience_level: "",
    locations: [
      {
        city: place || null,
        latitude: row.latitude != null && Number.isFinite(lat) ? lat : null,
        longitude: row.longitude != null && Number.isFinite(lng) ? lng : null,
        location: row.location ?? "",
      },
    ],
    date_posted: row.date_posted || row.first_seen_at || null,
    is_staffing: row.is_staffing === true,
  };
}

export type MpcWarehouseLocation = {
  city?: string | null;
  region?: string | null;
  country?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  /** US zip from the posting's own address text ("Middletown, NY, 10940"). */
  zip?: string | null;
};

/**
 * A zip follows the state ("NY, 10940", "New York 11412", "IL,60015"). A five-digit street
 * number ("18901 Linden Blvd") or a run of codes ("60015-05123-01106") isn't one.
 */
function usZipFromText(text: unknown): string | null {
  const matches = [...String(text ?? "").matchAll(/[A-Za-z]\s*,?\s*(\d{5})(?:-\d{4})?(?![\d-])/g)];
  return matches.length ? matches[matches.length - 1][1] : null;
}

export function readWarehouseLocations(raw: unknown): MpcWarehouseLocation[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .map((item) => {
      const lat = Number(item.latitude ?? item.lat);
      const lng = Number(item.longitude ?? item.lng ?? item.lon);
      return {
        city: item.city != null ? String(item.city) : null,
        region: item.region != null ? String(item.region) : null,
        country: item.country != null ? String(item.country) : null,
        latitude: Number.isFinite(lat) && item.latitude != null ? lat : null,
        longitude: Number.isFinite(lng) && item.longitude != null ? lng : null,
        zip: usZipFromText(item.postal_code) || usZipFromText(item.location),
      };
    });
}

/** Unknown country passes; a job stated elsewhere doesn't. */
export function jobInCountry(locations: MpcWarehouseLocation[], country: MpcSearchCountry): boolean {
  const stated = locations.map((loc) => mpcSearchCountryFromText(loc.country || "")).filter(Boolean);
  if (!stated.length) {
    const named = locations.map((loc) => String(loc.country || "").trim()).filter(Boolean);
    return named.length === 0;
  }
  return stated.includes(country);
}

export function haversineMiles(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 3958.8 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * The geo index can mis-pin a city ("Manhattan, Kansas" inside the NYC circle). Re-check the
 * job's own location coordinates; jobs without coordinates pass.
 */
export function jobWithinCircle(locations: MpcWarehouseLocation[], circle: MpcGeoCircle, slack = 1.25): boolean {
  const pinned = locations.filter((loc) => loc.latitude != null && loc.longitude != null);
  if (!pinned.length) return true;
  return pinned.some(
    (loc) => haversineMiles(circle, { lat: loc.latitude as number, lng: loc.longitude as number }) <= circle.radius_miles * slack
  );
}

/** Free-text zip geocodes can land ~10+ miles off, so only a zip well outside the circle counts. */
const ZIP_MARGIN_MILES = 15;

/** US zips stated on the posting, for a second opinion on the pin. */
export function jobUsZips(locations: MpcWarehouseLocation[]): string[] {
  return [...new Set(locations.map((loc) => loc.zip || "").filter(Boolean))];
}

export type MpcZipPin = { lat: number; lng: number; region: string | null };

/**
 * A pin can sit on a same-named neighborhood ("Middletown" is in the Bronx and in Orange
 * County). Drop the job only when every stated location has a zip placed in the stated state
 * and far outside the circle; anything we can't confirm keeps the job.
 */
export function jobZipsOutsideCircle(
  locations: MpcWarehouseLocation[],
  zipPins: Map<string, MpcZipPin | null>,
  circle: MpcGeoCircle,
  slack = 1.25
): boolean {
  if (!locations.length) return false;
  const limit = circle.radius_miles * slack + ZIP_MARGIN_MILES;
  return locations.every((loc) => {
    const pin = loc.zip ? zipPins.get(loc.zip) : null;
    if (!pin) return false;
    const stated = String(loc.region || "").trim().toLowerCase();
    if (!stated || stated !== String(pin.region || "").trim().toLowerCase()) return false;
    return haversineMiles(circle, pin) > limit;
  });
}

export function jobLocationLabel(locations: MpcWarehouseLocation[], workplace: string): string {
  const first = locations[0];
  const place = first ? [first.city, first.region].map((part) => String(part || "").trim()).filter(Boolean).join(", ") : "";
  const remote = /remote/i.test(workplace);
  if (remote) return place ? `Remote · ${place}` : "Remote";
  return place;
}

/** Staffing firms post client roles under a requisition number: "(1119604) Lead Software Engineer". */
export function titleLooksLikeAgencyRequisition(title: string): boolean {
  return /^\s*[([]?\s*(req\s*#?\s*)?\d{5,}\s*[)\]]/i.test(String(title || ""));
}

export function normalizeJobWorkModel(workplace: string): string {
  const t = String(workplace || "").toLowerCase().replace(/[^a-z]/g, "");
  if (t.includes("remote")) return "remote";
  if (t.includes("hybrid")) return "hybrid";
  if (t.includes("onsite") || t.includes("office")) return "onsite";
  return "";
}

export type MpcWarehouseJobRow = {
  id: string;
  title?: string | null;
  company_id?: string | null;
  company_name?: string | null;
  company_domain?: string | null;
  company_linkedin_url?: string | null;
  company_logo_url?: string | null;
  company_industries?: string[] | null;
  listing_url?: string | null;
  apply_url?: string | null;
  workplace_type?: string | null;
  experience_level?: string | null;
  locations?: unknown;
  date_posted?: string | null;
  /** Job-board rows: the board belongs to a staffing firm. */
  is_staffing?: boolean | null;
};

export type MpcWarehouseCompanyFacts = {
  id: string;
  domain?: string | null;
  logo_url?: string | null;
  is_agency?: boolean | null;
  industries?: string[] | null;
  company_size?: string | null;
  funding_stage?: string | null;
  funding_stage_norm?: string | null;
  ipo_status?: string | null;
  company_type?: string | null;
  /** Jobo `profile_json` H-1B arrays; absent when the company has no profile. */
  h1b_counts?: unknown;
  h1b_titles?: unknown;
};

export function normalizeCompanyDomain(value: string | null | undefined): string {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/.*$/, "");
}

/** Cache key for company facts: domain when we have one, else the warehouse company id. */
export function companyStageKey(domain: string, warehouseCompanyId: string): string {
  const d = normalizeCompanyDomain(domain);
  if (d) return d;
  return warehouseCompanyId ? `jobo:${warehouseCompanyId}` : "";
}

export type MpcSearchJobInsert = {
  workspace_id: string;
  search_id: string;
  warehouse_job_id: string;
  title: string;
  company_name: string;
  company_domain: string;
  company_linkedin_url: string;
  company_logo_url: string;
  warehouse_company_id: string;
  listing_url: string;
  location_label: string;
  work_model: string;
  experience_level: string;
  industries: string[];
  company_size: string;
  date_posted: string | null;
  /** Pay band, right-to-work flags, perks and H-1B record; left out when the column isn't there yet. */
  job_terms?: MpcJobTerms;
};

/**
 * Stored jobs whose company size the latest run reads differently, grouped by the new size so
 * each group is one update. Inserts skip jobs already stored, so without this a size fixed in
 * the warehouse (or by companySize.ts) never reached jobs found before. A blank new size does
 * replace a stored one: it means the records disagree, and a stub size mustn't linger.
 */
export function mpcSearchJobSizeUpdates(
  stored: Array<{ warehouse_job_id: string; company_size: string | null }>,
  fresh: Array<Pick<MpcSearchJobInsert, "warehouse_job_id" | "company_size">>
): Map<string, string[]> {
  const freshSize = new Map(fresh.map((row) => [row.warehouse_job_id, String(row.company_size || "").trim()]));
  const out = new Map<string, string[]>();
  for (const row of stored) {
    const size = freshSize.get(row.warehouse_job_id);
    if (size === undefined || size === String(row.company_size || "").trim()) continue;
    out.set(size, [...(out.get(size) || []), row.warehouse_job_id]);
  }
  return out;
}

/** What a stored job already has, for deciding what a fresh run can fill in. */
export type MpcStoredJobFacts = { terms: MpcJobTerms; work_model: string };

/**
 * Stored terms plus whatever a fresh read adds: pay, flags and perks only where none were
 * stored, and the H-1B record only when missing. Never drops or overwrites a stored value.
 */
export function mpcMergeJobTerms(stored: MpcJobTerms, fresh: MpcJobTerms | undefined): MpcJobTerms {
  if (!fresh) return stored;
  const perks = stored.perks?.length ? stored.perks : fresh.perks;
  const h1b = stored.h1b || fresh.h1b;
  return {
    pay: stored.pay || fresh.pay,
    flags: stored.flags.length ? stored.flags : fresh.flags,
    ...(perks?.length ? { perks } : {}),
    ...(h1b ? { h1b } : {}),
  };
}

function termsGained(stored: MpcJobTerms, merged: MpcJobTerms): boolean {
  return (
    (!stored.pay && Boolean(merged.pay)) ||
    (!stored.flags.length && merged.flags.length > 0) ||
    (!stored.perks?.length && Boolean(merged.perks?.length)) ||
    (!stored.h1b && Boolean(merged.h1b))
  );
}

/**
 * Updates for stored jobs: their terms with whatever this run could add (mpcMergeJobTerms),
 * and a work model when it was empty. Never overwrites or blanks a stored value.
 */
export function mpcSearchJobFactUpdates(
  stored: ReadonlyMap<string, MpcStoredJobFacts>,
  fresh: Array<Pick<MpcSearchJobInsert, "warehouse_job_id" | "work_model" | "job_terms">>
): Array<{ warehouse_job_id: string; job_terms?: MpcJobTerms; work_model?: string }> {
  const out: Array<{ warehouse_job_id: string; job_terms?: MpcJobTerms; work_model?: string }> = [];
  for (const row of fresh) {
    const have = stored.get(row.warehouse_job_id);
    if (!have) continue; // Not stored before: the insert wrote everything.
    const update: { warehouse_job_id: string; job_terms?: MpcJobTerms; work_model?: string } = { warehouse_job_id: row.warehouse_job_id };
    const merged = mpcMergeJobTerms(have.terms, row.job_terms);
    if (termsGained(have.terms, merged)) update.job_terms = merged;
    if (row.work_model && !have.work_model) update.work_model = row.work_model;
    if (update.job_terms || update.work_model) out.push(update);
  }
  return out;
}

export function searchJobInsert(
  search: Pick<MpcSharedSearchRow, "id" | "workspace_id">,
  job: MpcWarehouseJobRow,
  company: MpcWarehouseCompanyFacts | undefined
): MpcSearchJobInsert {
  const locations = readWarehouseLocations(job.locations);
  const workplace = String(job.workplace_type || "");
  const industries = [...(company?.industries || []), ...(job.company_industries || [])]
    .map((value) => String(value || "").trim())
    .filter(Boolean);
  return {
    workspace_id: search.workspace_id,
    search_id: search.id,
    warehouse_job_id: job.id,
    title: String(job.title || "").trim(),
    company_name: String(job.company_name || "").trim(),
    company_domain: normalizeCompanyDomain(company?.domain || job.company_domain),
    company_linkedin_url: String(job.company_linkedin_url || "").trim(),
    company_logo_url: String(job.company_logo_url || company?.logo_url || "").trim(),
    warehouse_company_id: String(job.company_id || "").trim(),
    listing_url: String(job.listing_url || job.apply_url || "").trim(),
    location_label: jobLocationLabel(locations, workplace),
    work_model: normalizeJobWorkModel(workplace),
    experience_level: String(job.experience_level || "").trim(),
    industries: [...new Set(industries)].slice(0, 12),
    company_size: String(company?.company_size || "").trim(),
    date_posted: job.date_posted || null,
  };
}
