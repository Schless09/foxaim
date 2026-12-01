/**
 * LinkedIn profile URL normalization. Used for workspace-level deduplication
 * (prospects.linkedin_url_normalized) and to extract the public identifier
 * that Unipile accepts in GET /v2/{account_id}/users/{public_identifier}.
 */

export type ParsedLinkedInUrl =
  | { ok: true; normalized: string; publicIdentifier: string; kind: "in" | "sales" }
  | { ok: false; error: string };

const HOST_RE = /^([a-z]{2,3}\.)?(www\.)?linkedin\.com$/i;

export function parseLinkedInProfileUrl(raw: string | null | undefined): ParsedLinkedInUrl {
  if (!raw) return { ok: false, error: "Missing LinkedIn URL" };
  let value = raw.trim();
  if (!value) return { ok: false, error: "Missing LinkedIn URL" };
  if (!/^https?:\/\//i.test(value)) value = `https://${value.replace(/^\/+/, "")}`;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, error: "Not a valid URL" };
  }
  if (!HOST_RE.test(url.hostname)) return { ok: false, error: "Not a linkedin.com URL" };

  const segments = url.pathname.split("/").filter(Boolean);
  if (segments[0]?.toLowerCase() === "in" && segments[1]) {
    let id: string;
    try {
      id = decodeURIComponent(segments[1]);
    } catch {
      return { ok: false, error: "Malformed profile identifier" };
    }
    id = id.trim();
    if (!/^[\p{L}\p{N}\-_%.]{2,100}$/u.test(id)) return { ok: false, error: "Malformed profile identifier" };
    const lower = id.toLowerCase();
    return { ok: true, normalized: `https://www.linkedin.com/in/${lower}`, publicIdentifier: lower, kind: "in" };
  }
  if (segments[0]?.toLowerCase() === "sales" && ["lead", "people"].includes(segments[1]?.toLowerCase() ?? "") && segments[2]) {
    const id = segments[2].split(",")[0];
    if (!/^[A-Za-z0-9_-]{10,}$/.test(id)) return { ok: false, error: "Malformed Sales Navigator identifier" };
    return { ok: true, normalized: `https://www.linkedin.com/sales/lead/${id}`, publicIdentifier: id, kind: "sales" };
  }
  return { ok: false, error: "Not a LinkedIn profile URL (expected linkedin.com/in/...)" };
}
