import { WAREHOUSE_REMOTE_JOB_SEARCH_ENABLED } from "@/lib/mpc/shared/warehouse-search-policy";
import { locationLooksUk } from "@/lib/mpc/shared/us-metro-presets";
import { matchUsMetroPreset } from "@/lib/mpc/shared/metro-presets";
import { classifyJobRole, normalizeTitleForMatch } from "@/lib/mpc/shared/role-classify";
import { expandWatchRoleFamilies, type RoleFamily } from "@/lib/mpc/shared/role-families";
import type { MpcCandidateProfile, MpcFact, MpcLevel } from "@/lib/mpc/candidateProfile";
import { expandMpcTitleShorthand } from "@/lib/mpc/candidateRoleFamilies";

/**
 * Shared candidate searches are keyed by role × track × market so candidates in the same
 * workspace who want the same kind of role in the same place share one search. Level
 * (senior vs staff) is not part of the key; it is filtered per candidate at match time.
 */

export type MpcSearchTrack = "ic" | "manager" | "executive";
export type MpcSearchCountry = "US" | "GB";

/**
 * Roles the warehouse taxonomy knows search by family. Leadership titles it can't place
 * ("VP of Sales") search by title instead.
 */
export type MpcSearchRole =
  | { kind: "family"; role_family: RoleFamily }
  | { kind: "title"; title: string };

export type MpcSearchMarket =
  | { kind: "metro"; country: MpcSearchCountry; metro_id: string; label: string }
  | { kind: "remote"; country: MpcSearchCountry };

export type MpcSharedSearchSpec = {
  key: string;
  role: MpcSearchRole;
  track: MpcSearchTrack;
  market: MpcSearchMarket;
};

const MAX_ROLES = 4;
const MAX_METROS = 3;
const MAX_SEARCHES = 8;

function factValue<T>(fact: MpcFact<T> | undefined): T | null {
  if (!fact || fact.state === "unknown") return null;
  return fact.value ?? null;
}

function slug(value: string): string {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function mpcSearchCountryFromText(value: string): MpcSearchCountry | "" {
  const text = String(value || "").trim().toLowerCase();
  if (!text) return "";
  if (/^(us|usa|u\.s\.a?\.?|united states( of america)?|america)$/.test(text)) return "US";
  if (/^(uk|gb|u\.k\.|great britain|united kingdom|england|scotland|wales|northern ireland)$/.test(text)) {
    return "GB";
  }
  return "";
}

export function mpcCandidateSearchCountry(profile: MpcCandidateProfile): MpcSearchCountry {
  const stated = mpcSearchCountryFromText(factValue(profile.country) || "");
  if (stated) return stated;
  const places = [...(factValue(profile.wants.locations) || []), factValue(profile.location) || ""];
  return places.some((place) => place && locationLooksUk(place)) ? "GB" : "US";
}

function isRemotePhrase(value: string): boolean {
  return /\b(remote|anywhere|wfh|work from home|distributed)\b/i.test(value);
}

export function mpcSearchMarketKey(market: MpcSearchMarket): string {
  return market.kind === "remote"
    ? `remote:${market.country}`
    : `metro:${market.country}:${market.metro_id}`;
}

/** Shorthand that would otherwise land on a narrower preset than the full city name. */
const PLACE_ALIASES: Array<[RegExp, string]> = [
  [/^(nyc|new york city|manhattan)$/i, "New York, NY"],
  [/^(sf|san fran)$/i, "San Francisco, CA"],
  [/^(la)$/i, "Los Angeles, CA"],
  [/^(dc|washington dc|washington d\.c\.)$/i, "Washington, DC"],
];

function metroMarket(place: string, country: MpcSearchCountry): MpcSearchMarket | null {
  const raw = String(place || "").trim();
  // A whole country isn't a metro: "US" geocoded to the middle of Kansas and searched 30 miles
  // around it, which only caught jobs whose location is just "United States".
  if (!raw || isRemotePhrase(raw) || mpcSearchCountryFromText(raw)) return null;
  const label = PLACE_ALIASES.find(([pattern]) => pattern.test(raw))?.[1] || raw;
  const preset = matchUsMetroPreset(label);
  if (preset) {
    const presetCountry: MpcSearchCountry = preset.region === "uk" ? "GB" : "US";
    return { kind: "metro", country: presetCountry, metro_id: preset.id, label: preset.label };
  }
  const id = slug(label.split(",")[0] || label);
  return id ? { kind: "metro", country, metro_id: `place-${id}`, label } : null;
}

/**
 * Where to look. Known office / hybrid preference → their metros; known remote → remote in
 * their country; unknown work model is open to both. No usable place → remote in country.
 * While remote search is off (as for Monitor Jobs), only metros are searched.
 */
export type MpcSearchOptions = {
  /** Defaults to the product switch Monitor Jobs uses (off: remote listings aren't searched). */
  remoteSearch?: boolean;
  /** Where to look when neither their wants nor where they live names a place (a workspace default). */
  defaultPlace?: string;
};

export function mpcSearchMarkets(
  profile: MpcCandidateProfile,
  { remoteSearch = WAREHOUSE_REMOTE_JOB_SEARCH_ENABLED, defaultPlace = "" }: MpcSearchOptions = {}
): MpcSearchMarket[] {
  const country = mpcCandidateSearchCountry(profile);
  const workModels = factValue(profile.wants.work_model) || [];
  const openToAny = workModels.length === 0;
  const wantsRemote = openToAny || workModels.includes("remote");
  const wantsOffice = openToAny || workModels.includes("onsite") || workModels.includes("hybrid");

  // "Anywhere in the US" names no metro; where they live does (and is reachable while remote
  // search is off), so a country-only want falls back to it like no want at all.
  const wantedPlaces = (factValue(profile.wants.locations) || []).filter((place) => !mpcSearchCountryFromText(place));
  const places = wantedPlaces.length ? wantedPlaces : [factValue(profile.location) || defaultPlace];
  const metros: MpcSearchMarket[] = [];
  const seen = new Set<string>();
  for (const place of places) {
    const market = metroMarket(place, country);
    if (!market) continue;
    const key = mpcSearchMarketKey(market);
    if (seen.has(key)) continue;
    seen.add(key);
    metros.push(market);
    if (metros.length >= MAX_METROS) break;
  }

  const out: MpcSearchMarket[] = [];
  // Remote-only candidates still get their metros: those roles are reachable, remote ones aren't shown.
  if (wantsOffice || !remoteSearch) out.push(...metros);
  if (remoteSearch && (wantsRemote || !out.length)) out.push({ kind: "remote", country });
  return out;
}

export function mpcTrackForLevel(level: MpcLevel | null): MpcSearchTrack | null {
  if (!level) return null;
  if (level === "manager" || level === "director") return "manager";
  if (level === "vp" || level === "c_level") return "executive";
  return "ic";
}

/** "Senior VP, Sales" and "VP of Sales" share one title search. */
export function mpcSearchTitleKey(title: string): string {
  return normalizeTitleForMatch(expandMpcTitleShorthand(title))
    .replace(/\bvice president\b/g, "vp")
    .replace(/\b(senior|junior|jr|lead|principal|staff|i{1,3}|iv|of|the|and)\b/g, " ")
    .replace(/[^a-z0-9+#]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function mpcSearchRoleKey(role: MpcSearchRole): string {
  return role.kind === "family" ? `family:${role.role_family}` : `title:${slug(mpcSearchTitleKey(role.title))}`;
}

export function mpcSharedSearchKey(spec: Omit<MpcSharedSearchSpec, "key">): string {
  return `${mpcSearchRoleKey(spec.role)}|${spec.track}|${mpcSearchMarketKey(spec.market)}`;
}

type RoleTrackPair = { role: MpcSearchRole; track: MpcSearchTrack };

/**
 * One role × track per target title. The title's own track wins ("Sales Manager" → manager);
 * a title with no track signal falls back to the candidate's level.
 */
export function mpcSearchRoles(profile: MpcCandidateProfile, fallbackTitle = ""): RoleTrackPair[] {
  const levelTrack = mpcTrackForLevel(factValue(profile.level));
  const targets = factValue(profile.wants.roles) || [];
  const titles = targets.length
    ? targets
    : [profile.current_title, factValue(profile.specialism) || "", fallbackTitle];
  const scope = factValue(profile.scope);

  const out: RoleTrackPair[] = [];
  const seen = new Set<string>();
  const add = (pair: RoleTrackPair) => {
    const key = `${mpcSearchRoleKey(pair.role)}|${pair.track}`;
    if (seen.has(key) || out.length >= MAX_ROLES) return;
    seen.add(key);
    out.push(pair);
  };

  for (const raw of titles) {
    const title = expandMpcTitleShorthand(raw);
    if (!title) continue;
    const classified = classifyJobRole(title);
    const titleTrack = classified.role_track === "unknown" ? null : classified.role_track;
    const track: MpcSearchTrack = targets.length
      ? titleTrack || levelTrack || "ic"
      : levelTrack || titleTrack || "ic";
    if (classified.role_family !== "unknown") {
      const role: MpcSearchRole = { kind: "family", role_family: classified.role_family };
      add({ role, track });
      // Stated target roles win; player-coach only widens a search we inferred from their title.
      if (!targets.length && scope === "player_coach" && track === "ic") add({ role, track: "manager" });
    } else if (track !== "ic" && mpcSearchTitleKey(title)) {
      add({ role: { kind: "title", title }, track });
    }
    if (!targets.length && out.length) break;
  }
  return out;
}

/**
 * Why a candidate has no searches, in words for the recruiter: no target role yet, or nowhere
 * we can search (remote-only with remote search off and no city). Empty when they have some.
 */
export function mpcNoSearchNote(profile: MpcCandidateProfile | null, fallbackTitle = "", options: MpcSearchOptions = {}): string {
  if (!profile || !mpcSearchRoles(profile, fallbackTitle).length) {
    return "Candidate saved. The transcript doesn't say which roles they want yet, so matching hasn't started.";
  }
  if (!mpcSearchMarkets(profile, options).length) {
    return "Candidate saved. They want remote work with no city named, and remote roles aren't searched yet, so matching hasn't started. Add a city they'd work in or near to start it.";
  }
  return "";
}

/** Every shared search this candidate needs, capped so one profile can't fan out unbounded. */
export function mpcSharedSearchSpecs(
  profile: MpcCandidateProfile | null,
  fallbackTitle = "",
  options: MpcSearchOptions = {}
): MpcSharedSearchSpec[] {
  if (!profile) return [];
  const roles = mpcSearchRoles(profile, fallbackTitle);
  if (!roles.length) return [];
  const markets = mpcSearchMarkets(profile, options);
  const all: MpcSharedSearchSpec[] = [];
  for (const { role, track } of roles) {
    for (const market of markets) {
      const spec = { role, track, market };
      all.push({ ...spec, key: mpcSharedSearchKey(spec) });
    }
  }
  const out = all.filter(
    (spec) => !all.some((other) => other.key !== spec.key && mpcSearchCovers(other, spec))
  );
  return out.slice(0, MAX_SEARCHES);
}

/**
 * A wider search covers a narrower one: same track and market, and the existing search's
 * family includes the wanted family (Software Engineer covers Backend Engineer).
 */
export function mpcSearchCovers(
  existing: Pick<MpcSharedSearchSpec, "role" | "track" | "market">,
  wanted: Pick<MpcSharedSearchSpec, "role" | "track" | "market">
): boolean {
  if (existing.track !== wanted.track) return false;
  if (mpcSearchMarketKey(existing.market) !== mpcSearchMarketKey(wanted.market)) return false;
  if (existing.role.kind === "title" || wanted.role.kind === "title") {
    return mpcSearchRoleKey(existing.role) === mpcSearchRoleKey(wanted.role);
  }
  if (existing.role.role_family === wanted.role.role_family) return true;
  return expandWatchRoleFamilies([existing.role.role_family]).includes(wanted.role.role_family);
}
