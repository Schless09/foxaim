import "server-only";
/**
 * People who already answered our outreach somewhere must not be enrolled in
 * a new campaign: they're a live conversation, not a cold lead.
 *
 * Two places know about replies:
 * - FoxAim itself: any enrollment of the same LinkedIn profile with a reply,
 *   in any workspace the caller can read (all of them are ours).
 * - Wilbur's unibox: Aimfox (including SDR accounts FoxAim can't reach) and
 *   Instantly email conversations, matched on LinkedIn URL or email.
 *
 * If Wilbur is configured but can't be read, this throws: enrolling someone
 * who replied is worse than retrying an import.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { check, UserFacingError } from "@/lib/actions";
import { wilburClient } from "@/lib/companies/sync";

const IN_CHUNK = 100;

export type ReplyLead = { prospectId: string; url: string | null; email: string | null };
export type PriorReply = { where: "foxaim" | "wilbur"; campaign: string | null; repliedAt: string | null };

function chunks<T>(items: T[], size = IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** The canonical profile URL: https://www.linkedin.com/in/<slug>, lowercase, no trailing slash. */
export function canonicalProfileUrl(url: string | null | undefined): string | null {
  const m = url?.trim().match(/linkedin\.com\/in\/([^/?#\s]+)/i);
  if (!m) return null;
  let slug = m[1];
  try {
    slug = decodeURIComponent(slug);
  } catch {
    /* keep it as written */
  }
  return `https://www.linkedin.com/in/${slug.toLowerCase()}`;
}

/** The spellings a stored URL may have for one canonical profile URL. */
function urlVariants(canonical: string): string[] {
  const slug = canonical.slice("https://www.linkedin.com/in/".length);
  const encoded = encodeURIComponent(slug);
  const bases = [...new Set([slug, encoded, encoded.replace(/%[0-9a-f]{2}/g, (s) => s.toUpperCase())])];
  return bases.flatMap((s) => [
    `https://www.linkedin.com/in/${s}`,
    `https://www.linkedin.com/in/${s}/`,
    `http://www.linkedin.com/in/${s}`,
    `https://linkedin.com/in/${s}`,
  ]);
}

function defaultWilbur(): SupabaseClient | null {
  try {
    return wilburClient();
  } catch {
    return null; // env not loadable (tests, scripts): FoxAim's own replies still count
  }
}

/**
 * Which of `leads` already replied to us, keyed by prospect id.
 * `wilbur: null` skips the Wilbur check; leave it out to use the configured one.
 */
export async function findPriorReplies(
  db: SupabaseClient,
  leads: ReplyLead[],
  opts: { wilbur?: SupabaseClient | null } = {},
): Promise<Map<string, PriorReply>> {
  const found = new Map<string, PriorReply>();
  const byUrl = new Map<string, string[]>();
  const byEmail = new Map<string, string[]>();
  for (const l of leads) {
    const url = canonicalProfileUrl(l.url);
    if (url) byUrl.set(url, [...(byUrl.get(url) ?? []), l.prospectId]);
    const email = l.email?.trim().toLowerCase();
    if (email) byEmail.set(email, [...(byEmail.get(email) ?? []), l.prospectId]);
  }
  const mark = (ids: string[] | undefined, r: PriorReply) => {
    for (const id of ids ?? []) if (!found.has(id)) found.set(id, r);
  };

  // FoxAim: the same profile, replied in any campaign. Deliberately not scoped
  // to one workspace: a reply to Nirat's workspace counts for Recruitcha's.
  const urls = [...byUrl.keys()];
  for (const part of chunks(urls)) {
    const same = check(await db.from("prospects").select("id, linkedin_url_normalized").in("linkedin_url_normalized", part)) as {
      id: string;
      linkedin_url_normalized: string;
    }[];
    const urlOf = new Map(same.map((p) => [p.id, p.linkedin_url_normalized]));
    for (const ids of chunks([...urlOf.keys()])) {
      const replied = check(
        await db.from("campaign_prospects").select("prospect_id, campaign_id, replied_at").in("prospect_id", ids).not("replied_at", "is", null),
      ) as { prospect_id: string; campaign_id: string; replied_at: string }[];
      for (const r of replied) mark(byUrl.get(urlOf.get(r.prospect_id)!), { where: "foxaim", campaign: r.campaign_id, repliedAt: r.replied_at });
    }
  }

  const wilbur = opts.wilbur === undefined ? defaultWilbur() : opts.wilbur;
  if (!wilbur) return found;
  type Conv = { lead_linkedin_url: string | null; lead_email: string | null; campaign_name: string | null; replied_at: string | null };
  const read = async (col: "lead_linkedin_url" | "lead_email", values: string[]) => {
    const { data, error } = await wilbur
      .from("unibox_conversations")
      .select("lead_linkedin_url, lead_email, campaign_name, replied_at")
      .in(col, values)
      .not("replied_at", "is", null);
    if (error) throw new UserFacingError(`Couldn't check Wilbur for earlier replies, so nobody was added. Try again. (${error.message})`);
    return (data ?? []) as Conv[];
  };
  for (const part of chunks(urls, 20)) {
    for (const c of await read("lead_linkedin_url", part.flatMap(urlVariants))) {
      mark(byUrl.get(canonicalProfileUrl(c.lead_linkedin_url) ?? ""), { where: "wilbur", campaign: c.campaign_name, repliedAt: c.replied_at });
    }
  }
  for (const part of chunks([...byEmail.keys()])) {
    for (const c of await read("lead_email", part)) {
      mark(byEmail.get(c.lead_email?.trim().toLowerCase() ?? ""), { where: "wilbur", campaign: c.campaign_name, repliedAt: c.replied_at });
    }
  }
  return found;
}
