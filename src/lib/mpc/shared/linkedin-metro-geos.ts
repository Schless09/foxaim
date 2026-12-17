/**
 * LinkedIn geoId + label for each US metro preset.
 * Ported from Wilbur `lib/charlotte/linkedin-metro-geos.ts` (regenerated 2026-07-27)
 * so GTM watches with free-text cities ("San Francisco") resolve LinkedIn geos
 * without a stored override.
 *
 * Bay/NYC sub-buckets share parent metro geos. Entries were resolved via
 * Harvest /linkedin/geo-id-search (see Wilbur scripts/resolve-linkedin-metro-geos.ts).
 */

import type { UsMetroPresetId } from "@/lib/mpc/shared/us-metro-presets";

export type LinkedinMetroGeo = {
  geoId: string;
  location: string;
};

/**
 * Full map: every UsMetroPresetId → LinkedIn geo.
 * Keep in sync with Wilbur (`npx tsx scripts/resolve-linkedin-metro-geos.ts --write`).
 */
export const LINKEDIN_GEO_BY_METRO_ID: Record<UsMetroPresetId, LinkedinMetroGeo> = {
  sf_oakland: { geoId: "90000084", location: "San Francisco Bay Area" },
  east_bay: { geoId: "90000084", location: "San Francisco Bay Area" },
  south_bay: { geoId: "90000084", location: "San Francisco Bay Area" },
  peninsula: { geoId: "90000084", location: "San Francisco Bay Area" },
  full_bay_area: { geoId: "90000084", location: "San Francisco Bay Area" },
  nyc_core: { geoId: "90000070", location: "New York City Metropolitan Area" },
  nyc_boroughs: { geoId: "90000070", location: "New York City Metropolitan Area" },
  nyc_nj: { geoId: "90000070", location: "New York City Metropolitan Area" },
  nyc_tri_state: { geoId: "90000070", location: "New York City Metropolitan Area" },
  boston: { geoId: "90000007", location: "Greater Boston" },
  providence: { geoId: "106094923", location: "Providence, Rhode Island, United States" },
  hartford: { geoId: "101325776", location: "Hartford, Connecticut, United States" },
  albany: { geoId: "90000016", location: "Albany, New York Metropolitan Area" },
  buffalo: { geoId: "103676418", location: "Buffalo, New York, United States" },
  rochester_ny: { geoId: "90000684", location: "Rochester, New York Metropolitan Area" },
  syracuse: { geoId: "90000816", location: "Greater Syracuse-Auburn Area" },
  scranton: { geoId: "90000756", location: "Greater Scranton Area" },
  philadelphia: { geoId: "90000077", location: "Greater Philadelphia" },
  pittsburgh: { geoId: "101351937", location: "Pittsburgh, Pennsylvania, United States" },
  baltimore: { geoId: "90000097", location: "Washington DC-Baltimore Area" },
  washington_dc: { geoId: "90000097", location: "Washington DC-Baltimore Area" },
  northern_virginia: { geoId: "90000097", location: "Washington DC-Baltimore Area" },
  richmond: { geoId: "102114334", location: "Richmond, Virginia, United States" },
  norfolk_virginia_beach: { geoId: "104167482", location: "Norfolk, Virginia, United States" },
  wilmington_de: { geoId: "105138576", location: "Wilmington, Delaware, United States" },
  princeton_nj: { geoId: "106031264", location: "Princeton, New Jersey, United States" },
  atlanta: { geoId: "90000052", location: "Atlanta Metropolitan Area" },
  charlotte: { geoId: "102264677", location: "Charlotte, North Carolina, United States" },
  raleigh_durham: { geoId: "90000664", location: "Raleigh-Durham-Chapel Hill Area" },
  greensboro: { geoId: "106414689", location: "Greensboro, North Carolina, United States" },
  charleston_sc: { geoId: "90000144", location: "Charleston, South Carolina Metropolitan Area" },
  columbia_sc: { geoId: "90000176", location: "Columbia, South Carolina Metropolitan Area" },
  greenville_sc: { geoId: "102419620", location: "Greenville, South Carolina, United States" },
  asheville: { geoId: "101772619", location: "Asheville, North Carolina, United States" },
  jacksonville: { geoId: "100868799", location: "Jacksonville, Florida, United States" },
  orlando: { geoId: "105142029", location: "Orlando, Florida, United States" },
  tampa: { geoId: "90000828", location: "Greater Tampa Bay Area" },
  miami: { geoId: "90000056", location: "Miami-Fort Lauderdale Area" },
  fort_lauderdale: { geoId: "90000056", location: "Miami-Fort Lauderdale Area" },
  west_palm_beach: { geoId: "90000056", location: "Miami-Fort Lauderdale Area" },
  tallahassee: { geoId: "90000824", location: "Tallahassee Metropolitan Area" },
  gainesville_fl: { geoId: "90000290", location: "Gainesville Metropolitan Area" },
  nashville: { geoId: "90000536", location: "Nashville Metropolitan Area" },
  memphis: { geoId: "90000492", location: "Memphis Metropolitan Area" },
  knoxville: { geoId: "90000384", location: "Knoxville Metropolitan Area" },
  chattanooga: { geoId: "100380745", location: "Chattanooga, Tennessee, United States" },
  birmingham: { geoId: "90000100", location: "Greater Birmingham, Alabama Area" },
  huntsville: { geoId: "105142920", location: "Huntsville, Alabama, United States" },
  new_orleans: { geoId: "106689237", location: "New Orleans, Louisiana, United States" },
  baton_rouge: { geoId: "90000076", location: "Baton Rouge Metropolitan Area" },
  louisville: { geoId: "90000452", location: "Louisville Metropolitan Area" },
  lexington: { geoId: "90000428", location: "Greater Lexington Area" },
  savannah: { geoId: "90000752", location: "Greater Savannah Area" },
  chicago: { geoId: "90000014", location: "Greater Chicago Area" },
  milwaukee: { geoId: "105240372", location: "Milwaukee, Wisconsin, United States" },
  madison: { geoId: "90000472", location: "Greater Madison Area" },
  minneapolis: { geoId: "90000512", location: "Greater Minneapolis-St. Paul Area" },
  detroit: { geoId: "90000035", location: "Detroit Metropolitan Area" },
  ann_arbor: { geoId: "102965250", location: "Ann Arbor, Michigan, United States" },
  grand_rapids: { geoId: "90000300", location: "Grand Rapids Metropolitan Area" },
  indianapolis: { geoId: "100871315", location: "Indianapolis, Indiana, United States" },
  columbus_oh: { geoId: "90000184", location: "Columbus, Ohio Metropolitan Area" },
  cleveland: { geoId: "102356711", location: "Cleveland, Ohio, United States" },
  cincinnati: { geoId: "90000021", location: "Cincinnati Metropolitan Area" },
  dayton: { geoId: "90000200", location: "Dayton Metropolitan Area" },
  toledo: { geoId: "90000840", location: "Toledo, Ohio Metropolitan Area" },
  st_louis: { geoId: "104428936", location: "St Louis, Missouri, United States" },
  kansas_city: { geoId: "90000376", location: "Kansas City Metropolitan Area" },
  omaha: { geoId: "90000592", location: "Omaha Metropolitan Area" },
  des_moines: { geoId: "90000212", location: "Des Moines Metropolitan Area" },
  cedar_rapids: { geoId: "106585497", location: "Cedar Rapids, Iowa, United States" },
  wichita: { geoId: "90000904", location: "Wichita, Kansas Metropolitan Area" },
  fargo: { geoId: "102300628", location: "Fargo, North Dakota, United States" },
  sioux_falls: { geoId: "90000776", location: "Greater Sioux Falls Area" },
  dallas_fort_worth: { geoId: "90000031", location: "Dallas-Fort Worth Metroplex" },
  austin: { geoId: "90000064", location: "Austin, Texas Metropolitan Area" },
  houston: { geoId: "103743442", location: "Houston, Texas, United States" },
  san_antonio: { geoId: "90000724", location: "San Antonio, Texas Metropolitan Area" },
  el_paso: { geoId: "90000232", location: "El Paso Metropolitan Area" },
  oklahoma_city: { geoId: "90000588", location: "Oklahoma City Metropolitan Area" },
  tulsa: { geoId: "90000856", location: "Tulsa Metropolitan Area" },
  little_rock: { geoId: "90000440", location: "Little Rock Metropolitan Area" },
  denver: { geoId: "90000034", location: "Denver Metropolitan Area" },
  boulder: { geoId: "90000034", location: "Denver Metropolitan Area" },
  colorado_springs: { geoId: "90000172", location: "Greater Colorado Springs Area" },
  salt_lake_city: { geoId: "90000716", location: "Salt Lake City Metropolitan Area" },
  provo: { geoId: "106484743", location: "Provo, Utah, United States" },
  phoenix: { geoId: "90000620", location: "Greater Phoenix Area" },
  tucson: { geoId: "90000852", location: "Greater Tucson Area" },
  albuquerque: { geoId: "90000020", location: "Albuquerque-Santa Fe Metropolitan Area" },
  boise: { geoId: "90000108", location: "Boise Metropolitan Area" },
  las_vegas: { geoId: "90000412", location: "Las Vegas Metropolitan Area" },
  reno: { geoId: "90000672", location: "Greater Reno Area" },
  los_angeles: { geoId: "90000049", location: "Los Angeles Metropolitan Area" },
  orange_county: { geoId: "103575230", location: "Irvine, California, United States" },
  san_diego: { geoId: "90010472", location: "San Diego Metropolitan Area" },
  santa_barbara: { geoId: "106474520", location: "Santa Barbara, California, United States" },
  sacramento: { geoId: "101857797", location: "Sacramento, California, United States" },
  fresno: { geoId: "101272817", location: "Fresno, California, United States" },
  portland_or: { geoId: "90000079", location: "Portland, Oregon Metropolitan Area" },
  eugene: { geoId: "90010498", location: "Greater Eugene-Springfield Area" },
  seattle: { geoId: "90000091", location: "Greater Seattle Area" },
  bellevue_eastside: { geoId: "90000091", location: "Greater Seattle Area" },
  tacoma: { geoId: "90000091", location: "Greater Seattle Area" },
  spokane: { geoId: "106141823", location: "Spokane, Washington, United States" },
  honolulu: { geoId: "90010483", location: "Honolulu Metropolitan Area" },
  anchorage: { geoId: "90000038", location: "Greater Anchorage Area" },
  bozeman: { geoId: "104288072", location: "Bozeman, Montana, United States" },
  missoula: { geoId: "90010492", location: "Greater Missoula Area" },
  london: { geoId: "90009496", location: "London Area, United Kingdom" },
  manchester_uk: { geoId: "90009564", location: "Greater Manchester, United Kingdom" },
  birmingham_uk: { geoId: "101075642", location: "Birmingham, England, United Kingdom" },
  edinburgh: { geoId: "107218064", location: "Edinburgh, Scotland, United Kingdom" },
  glasgow: { geoId: "102452407", location: "Glasgow, Scotland, United Kingdom" },
  bristol_uk: { geoId: "105025079", location: "Bristol, England, United Kingdom" },
  leeds: { geoId: "102396387", location: "Leeds, England, United Kingdom" },
  belfast: { geoId: "107042662", location: "Belfast, Northern Ireland, United Kingdom" },
};

export function linkedinGeoForMetroId(id: UsMetroPresetId): LinkedinMetroGeo | null {
  const geo = LINKEDIN_GEO_BY_METRO_ID[id];
  if (!geo?.geoId?.trim()) return null;
  return geo;
}
