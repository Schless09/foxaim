/**
 * Match free-text hiring locations to {@link US_METRO_PRESETS} for warehouse
 * city seeds + per-metro radius pins.
 */
import {
  US_METRO_PRESETS,
  US_METRO_PRESET_BY_ID,
  isUsMetroPresetId,
  locationLooksUk,
  type UsMetroPresetDef,
} from "@/lib/mpc/shared/us-metro-presets";
import { LINKEDIN_GEO_BY_METRO_ID } from "@/lib/mpc/shared/linkedin-metro-geos";

export type MetroMarketPin = {
  label: string;
  latitude: number;
  longitude: number;
  /** Per-metro radius from preset (miles → km). */
  radius_km: number;
  preset_id: string;
};

export type MetroPresetExpansion = {
  /** Deduped city strings for SQL / text match (seeds + preset cities). */
  locations: string[];
  matchedPresets: UsMetroPresetDef[];
  metroPins: MetroMarketPin[];
  /** Seeds that did not map to a metro (still need AI expand / geocode). */
  unmatchedSeeds: string[];
};

export function milesToKm(miles: number): number {
  return miles * 1.609344;
}

function compactKey(value: string): string {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\u2013\u2014]/g, "-") // en/em dash → hyphen
    .replace(/\s+/g, "");
}

function stateAbbrFromCenterLabel(centerLabel: string): string | null {
  const match = centerLabel.match(/,\s*([A-Z]{2})\b/);
  return match?.[1] ?? null;
}

function seedPrimaryToken(location: string): string {
  return String(location || "")
    .split(",")[0]
    ?.trim() || String(location || "").trim();
}

function normalizeLabelKey(value: string): string {
  return compactKey(value).replace(/-/g, "");
}

/**
 * Presets whose LinkedIn geo label is this exact chip
 * ("Greater Boston", "Miami-Fort Lauderdale Area"). Several presets can share one geo.
 */
function presetsSharingLinkedinLabel(location: string): UsMetroPresetDef[] {
  const key = normalizeLabelKey(location);
  if (!key) return [];
  return US_METRO_PRESETS.filter((preset) => {
    const geo = LINKEDIN_GEO_BY_METRO_ID[preset.id];
    return Boolean(geo?.location && normalizeLabelKey(geo.location) === key);
  });
}

function widestPreset(presets: UsMetroPresetDef[]): UsMetroPresetDef | null {
  if (!presets.length) return null;
  return [...presets].sort(
    (a, b) => b.radius_miles - a.radius_miles || a.id.localeCompare(b.id)
  )[0];
}

/**
 * Preset id, label, or member city. Does not use LinkedIn geo display names.
 * Prefer: preset id → label → city membership (smallest radius = most specific).
 */
function matchLabeledMetroPreset(location: string): UsMetroPresetDef | null {
  const raw = String(location || "").trim();
  if (!raw) return null;

  const primary = seedPrimaryToken(raw);
  const idKey = primary.toLowerCase().replace(/\s+/g, "_");
  const prefersUk = locationLooksUk(raw);

  const inSeedMarket = (preset: UsMetroPresetDef): boolean =>
    prefersUk ? preset.region === "uk" : preset.region !== "uk";

  if (isUsMetroPresetId(idKey)) {
    const byId = US_METRO_PRESET_BY_ID[idKey];
    if (inSeedMarket(byId)) return byId;
  }

  const labelKey = normalizeLabelKey(primary);
  const byLabel = US_METRO_PRESETS.find(
    (p) =>
      inSeedMarket(p) &&
      (normalizeLabelKey(p.label) === labelKey ||
        normalizeLabelKey(p.center_label.split("(")[0] || "") === labelKey)
  );
  if (byLabel) return byLabel;

  // Unqualified "London" / "Edinburgh" — UK-only labels, no US namesake preset.
  if (!prefersUk) {
    const ukOnlyLabel = US_METRO_PRESETS.find(
      (p) =>
        p.region === "uk" &&
        (normalizeLabelKey(p.label) === labelKey ||
          normalizeLabelKey(p.center_label.split("(")[0] || "") === labelKey)
    );
    if (ukOnlyLabel) {
      const usLabelClash = US_METRO_PRESETS.some(
        (p) => p.region !== "uk" && normalizeLabelKey(p.label) === labelKey
      );
      if (!usLabelClash) return ukOnlyLabel;
    }
  }

  // Fuzzy: "Bay Area" / "San Francisco Bay Area" → full_bay_area
  if (/bay\s*area/i.test(primary) || /san\s*francisco\s*bay/i.test(primary)) {
    return US_METRO_PRESET_BY_ID.full_bay_area;
  }
  if (/greater\s*nyc|tri-?state|nyc\s*metro/i.test(primary)) {
    return US_METRO_PRESET_BY_ID.nyc_tri_state;
  }
  if (/^nyc$/i.test(primary) || /^new\s*york\s*city$/i.test(primary)) {
    return US_METRO_PRESET_BY_ID.nyc_boroughs;
  }
  if (/northern\s*ireland/i.test(primary)) {
    return US_METRO_PRESET_BY_ID.belfast;
  }

  const cityKey = compactKey(primary);
  const containing = US_METRO_PRESETS.filter(
    (p) => inSeedMarket(p) && p.cities.some((c) => compactKey(c) === cityKey)
  );
  if (!containing.length) {
    if (prefersUk) return null;
    const ukOnlyCity = US_METRO_PRESETS.filter(
      (p) => p.region === "uk" && p.cities.some((c) => compactKey(c) === cityKey)
    );
    const usCityClash = US_METRO_PRESETS.some(
      (p) => p.region !== "uk" && p.cities.some((c) => compactKey(c) === cityKey)
    );
    if (ukOnlyCity.length && !usCityClash) {
      ukOnlyCity.sort((a, b) => a.radius_miles - b.radius_miles);
      return ukOnlyCity[0] ?? null;
    }
    return null;
  }

  // Prefer presets where this city is the primary seed, then tighter radius.
  containing.sort((a, b) => {
    const aPrimary = compactKey(a.cities[0] || "") === cityKey ? 0 : 1;
    const bPrimary = compactKey(b.cities[0] || "") === cityKey ? 0 : 1;
    if (aPrimary !== bPrimary) return aPrimary - bPrimary;
    return a.radius_miles - b.radius_miles;
  });
  return containing[0] ?? null;
}

/**
 * Pick the best metro preset for one seed location.
 * Label/city matches win. LinkedIn chips that don't match a preset label
 * ("Greater Boston", "Miami-Fort Lauderdale Area") fall back to the catalog geo name.
 */
export function matchUsMetroPreset(location: string): UsMetroPresetDef | null {
  const labeled = matchLabeledMetroPreset(location);
  if (labeled) return labeled;
  return widestPreset(presetsSharingLinkedinLabel(location));
}
