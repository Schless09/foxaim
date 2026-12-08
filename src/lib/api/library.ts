import "server-only";
/**
 * Prospect lookup, tagging and template operations for the public API / MCP.
 * `ctx.db` is the service-role client: every query is scoped to ctx.workspaceId.
 */
import { z } from "zod";
import { audit } from "@/lib/audit";
import { parseLinkedInProfileUrl } from "@/lib/prospects/linkedin-url";
import { normalizeEmail } from "@/lib/email/address";
import { resumeWaitingForEmail } from "@/lib/instantly/enroll";
import type { ApiContext } from "./auth";
import { ApiError } from "./http";

type Ctx = Pick<ApiContext, "db" | "workspaceId" | "keyId" | "grantId" | "userId" | "client">;

const MAX_IDS = 500;

function dbError(error: { message: string } | null) {
  if (error) throw new ApiError(500, "internal_error", "Database error");
}

/** Removes characters with meaning in PostgREST filter strings. */
const safeSearch = (q: string) => q.replace(/[,()%*\\:"']/g, " ").trim().slice(0, 100);

// ---------------------------------------------------------------------------
// find_prospects
// ---------------------------------------------------------------------------

export const findProspectsInput = z.object({
  linkedin_url: z.string().max(500).optional().describe("Exact LinkedIn profile URL to look up"),
  query: z.string().max(100).optional().describe("Search name, company, job title or email"),
  campaign_id: z.string().optional().describe("Only prospects enrolled in this campaign"),
  tag: z.string().max(40).optional().describe("Only prospects with this tag"),
  limit: z.number().int().min(1).max(100).optional().describe("Maximum results (default 25)"),
});

type ProspectRow = {
  id: string;
  first_name: string | null;
  last_name: string | null;
  linkedin_url: string;
  company: string | null;
  job_title: string | null;
  email: string | null;
  created_at: string;
};

async function idsIn(ctx: Ctx, table: string, filter: [string, string], column = "prospect_id") {
  const { data, error } = await ctx.db.from(table).select(column).eq("workspace_id", ctx.workspaceId).eq(filter[0], filter[1]).limit(5000);
  dbError(error);
  return ((data ?? []) as unknown as Record<string, string>[]).map((r) => r[column]);
}

export async function findProspects(ctx: Ctx, input: z.infer<typeof findProspectsInput>) {
  let q = ctx.db
    .from("prospects")
    .select("id, first_name, last_name, linkedin_url, company, job_title, email, created_at")
    .eq("workspace_id", ctx.workspaceId)
    .is("deleted_at", null);

  if (input.linkedin_url) {
    const parsed = parseLinkedInProfileUrl(input.linkedin_url);
    if (!parsed.ok) throw new ApiError(400, "validation_error", `linkedin_url: ${parsed.error}`);
    q = q.eq("linkedin_url_normalized", parsed.normalized);
  }
  if (input.query) {
    const term = safeSearch(input.query);
    if (term) q = q.or(["first_name", "last_name", "company", "job_title", "email"].map((c) => `${c}.ilike.%${term}%`).join(","));
  }
  const restrict: string[][] = [];
  if (input.campaign_id) restrict.push(await idsIn(ctx, "campaign_prospects", ["campaign_id", input.campaign_id]));
  if (input.tag) {
    const { data: tag } = await ctx.db.from("tags").select("id").eq("workspace_id", ctx.workspaceId).ilike("name", input.tag).maybeSingle();
    restrict.push(tag ? await idsIn(ctx, "prospect_tags", ["tag_id", (tag as { id: string }).id]) : []);
  }
  if (restrict.length) {
    const ids = restrict.reduce((a, b) => a.filter((x) => b.includes(x)));
    if (ids.length === 0) return { prospects: [], count: 0 };
    q = q.in("id", ids.slice(0, 1000));
  }

  const { data, error } = await q.order("created_at", { ascending: false }).limit(input.limit ?? 25);
  dbError(error);
  const rows = (data ?? []) as ProspectRow[];
  if (rows.length === 0) return { prospects: [], count: 0 };
  const ids = rows.map((r) => r.id);

  const [tagLinks, custom, enrollments] = await Promise.all([
    ctx.db.from("prospect_tags").select("prospect_id, tag_id").eq("workspace_id", ctx.workspaceId).in("prospect_id", ids),
    ctx.db.from("prospect_custom_fields").select("prospect_id, key, value").eq("workspace_id", ctx.workspaceId).in("prospect_id", ids),
    ctx.db.from("campaign_prospects").select("prospect_id, campaign_id, status, connection_status").eq("workspace_id", ctx.workspaceId).in("prospect_id", ids),
  ]);
  dbError(tagLinks.error ?? custom.error ?? enrollments.error);
  const links = (tagLinks.data ?? []) as { prospect_id: string; tag_id: string }[];
  const enr = (enrollments.data ?? []) as { prospect_id: string; campaign_id: string; status: string; connection_status: string }[];

  const [tags, campaigns] = await Promise.all([
    links.length ? ctx.db.from("tags").select("id, name").eq("workspace_id", ctx.workspaceId).in("id", [...new Set(links.map((l) => l.tag_id))]) : Promise.resolve({ data: [], error: null }),
    enr.length ? ctx.db.from("campaigns").select("id, name").eq("workspace_id", ctx.workspaceId).in("id", [...new Set(enr.map((e) => e.campaign_id))]) : Promise.resolve({ data: [], error: null }),
  ]);
  dbError(tags.error ?? campaigns.error);
  const tagName = new Map(((tags.data ?? []) as { id: string; name: string }[]).map((t) => [t.id, t.name]));
  const campaignName = new Map(((campaigns.data ?? []) as { id: string; name: string }[]).map((c) => [c.id, c.name]));

  return {
    count: rows.length,
    prospects: rows.map((p) => ({
      ...p,
      tags: links.filter((l) => l.prospect_id === p.id).map((l) => tagName.get(l.tag_id)).filter(Boolean),
      custom_fields: Object.fromEntries(((custom.data ?? []) as { prospect_id: string; key: string; value: string | null }[]).filter((c) => c.prospect_id === p.id).map((c) => [c.key, c.value])),
      campaigns: enr
        .filter((e) => e.prospect_id === p.id)
        .map((e) => ({ campaign_id: e.campaign_id, name: campaignName.get(e.campaign_id) ?? null, status: e.status, connection_status: e.connection_status })),
    })),
  };
}

// ---------------------------------------------------------------------------
// tag_prospects
// ---------------------------------------------------------------------------

export const tagProspectsInput = z
  .object({
    prospect_ids: z.array(z.string().uuid()).max(MAX_IDS).optional().describe("Prospect ids from find_prospects"),
    linkedin_urls: z.array(z.string().max(500)).max(MAX_IDS).optional().describe("LinkedIn profile URLs of existing prospects"),
    tags: z.array(z.string().trim().min(1).max(40)).min(1).max(10).describe("Tags to add; created if they don't exist"),
  })
  .refine((v) => (v.prospect_ids?.length ?? 0) + (v.linkedin_urls?.length ?? 0) > 0, "Send prospect_ids or linkedin_urls");

export async function tagProspects(ctx: Ctx, input: z.infer<typeof tagProspectsInput>) {
  const found = new Map<string, string>(); // prospect id -> how it was requested
  const notFound: string[] = [];

  if (input.prospect_ids?.length) {
    const want = [...new Set(input.prospect_ids)];
    const { data, error } = await ctx.db.from("prospects").select("id").eq("workspace_id", ctx.workspaceId).is("deleted_at", null).in("id", want);
    dbError(error);
    const have = new Set(((data ?? []) as { id: string }[]).map((r) => r.id));
    for (const id of want) {
      if (have.has(id)) found.set(id, id);
      else notFound.push(id);
    }
  }
  if (input.linkedin_urls?.length) {
    const byNormalized = new Map<string, string>();
    for (const raw of input.linkedin_urls) {
      const p = parseLinkedInProfileUrl(raw);
      if (p.ok) byNormalized.set(p.normalized, raw);
      else notFound.push(raw);
    }
    if (byNormalized.size) {
      const { data, error } = await ctx.db
        .from("prospects")
        .select("id, linkedin_url_normalized")
        .eq("workspace_id", ctx.workspaceId)
        .is("deleted_at", null)
        .in("linkedin_url_normalized", [...byNormalized.keys()]);
      dbError(error);
      const rows = (data ?? []) as { id: string; linkedin_url_normalized: string }[];
      for (const r of rows) found.set(r.id, byNormalized.get(r.linkedin_url_normalized)!);
      const matched = new Set(rows.map((r) => r.linkedin_url_normalized));
      for (const [n, raw] of byNormalized) if (!matched.has(n)) notFound.push(raw);
    }
  }

  const tagIds: string[] = [];
  const tagNames = [...new Map(input.tags.map((t) => [t.toLowerCase(), t])).values()];
  if (found.size) {
    for (const name of tagNames) {
      const { data: existing } = await ctx.db.from("tags").select("id").eq("workspace_id", ctx.workspaceId).ilike("name", name).maybeSingle();
      if (existing) tagIds.push((existing as { id: string }).id);
      else {
        const { data, error } = await ctx.db.from("tags").insert({ workspace_id: ctx.workspaceId, name }).select("id").single();
        dbError(error);
        tagIds.push((data as { id: string }).id);
      }
    }
    const rows = [...found.keys()].flatMap((pid) => tagIds.map((tag_id) => ({ workspace_id: ctx.workspaceId, prospect_id: pid, tag_id })));
    const { error } = await ctx.db.from("prospect_tags").upsert(rows, { onConflict: "prospect_id,tag_id", ignoreDuplicates: true });
    dbError(error);
    await audit({
      workspaceId: ctx.workspaceId,
      actorId: ctx.userId,
      apiKeyId: ctx.keyId,
      oauthGrantId: ctx.grantId,
      action: "prospects.tagged_via_api",
      metadata: { client: ctx.client, prospects: found.size, tags: tagNames },
    });
  }
  return { tagged: found.size, tags: tagNames, not_found: notFound };
}

// ---------------------------------------------------------------------------
// set_prospect_emails
// ---------------------------------------------------------------------------

export const setProspectEmailsInput = z.object({
  prospects: z
    .array(
      z
        .object({
          prospect_id: z.string().uuid().optional().describe("Prospect id from find_prospects"),
          linkedin_url: z.string().max(500).optional().describe("LinkedIn profile URL of an existing prospect"),
          email: z.string().max(320).describe("Email address to store on the prospect"),
        })
        .refine((v) => Boolean(v.prospect_id || v.linkedin_url), "Send prospect_id or linkedin_url"),
    )
    .min(1)
    .max(MAX_IDS)
    .describe("Prospects and their email addresses"),
  overwrite: z.boolean().optional().describe("Replace an email the prospect already has (default false: only fill missing emails)"),
});

/**
 * Stores email addresses on existing prospects. Enrollments waiting on an
 * "Add to Instantly" step for an email resume right away.
 */
export async function setProspectEmails(ctx: Ctx, input: z.infer<typeof setProspectEmailsInput>) {
  const invalid: string[] = [];
  const notFound: string[] = [];
  const byId = new Map<string, string>(); // prospect id -> email
  const byUrl = new Map<string, { raw: string; email: string }>();
  for (const row of input.prospects) {
    const email = normalizeEmail(row.email);
    const label = row.prospect_id ?? row.linkedin_url ?? "";
    if (!email) {
      invalid.push(label);
      continue;
    }
    if (row.prospect_id) byId.set(row.prospect_id, email);
    else {
      const p = parseLinkedInProfileUrl(row.linkedin_url!);
      if (p.ok) byUrl.set(p.normalized, { raw: row.linkedin_url!, email });
      else notFound.push(row.linkedin_url!);
    }
  }

  const targets = new Map<string, { email: string; current: string | null }>();
  if (byId.size) {
    const { data, error } = await ctx.db.from("prospects").select("id, email").eq("workspace_id", ctx.workspaceId).is("deleted_at", null).in("id", [...byId.keys()]);
    dbError(error);
    const rows = (data ?? []) as { id: string; email: string | null }[];
    for (const r of rows) targets.set(r.id, { email: byId.get(r.id)!, current: r.email });
    for (const id of byId.keys()) if (!rows.some((r) => r.id === id)) notFound.push(id);
  }
  if (byUrl.size) {
    const { data, error } = await ctx.db
      .from("prospects")
      .select("id, email, linkedin_url_normalized")
      .eq("workspace_id", ctx.workspaceId)
      .is("deleted_at", null)
      .in("linkedin_url_normalized", [...byUrl.keys()]);
    dbError(error);
    const rows = (data ?? []) as { id: string; email: string | null; linkedin_url_normalized: string }[];
    for (const r of rows) targets.set(r.id, { email: byUrl.get(r.linkedin_url_normalized)!.email, current: r.email });
    const matched = new Set(rows.map((r) => r.linkedin_url_normalized));
    for (const [n, v] of byUrl) if (!matched.has(n)) notFound.push(v.raw);
  }

  const updated: string[] = [];
  let unchanged = 0;
  let keptExisting = 0;
  for (const [id, t] of targets) {
    if (normalizeEmail(t.current) === t.email) {
      unchanged++;
      continue;
    }
    if (t.current && !input.overwrite) {
      keptExisting++;
      continue;
    }
    const { error } = await ctx.db.from("prospects").update({ email: t.email }).eq("workspace_id", ctx.workspaceId).eq("id", id);
    dbError(error);
    updated.push(id);
  }

  // Anyone who now has an email (new or already stored) and was waiting for one resumes.
  const resumed = await resumeWaitingForEmail(ctx.workspaceId, [...targets.keys()]);
  if (updated.length) {
    await audit({
      workspaceId: ctx.workspaceId,
      actorId: ctx.userId,
      apiKeyId: ctx.keyId,
      oauthGrantId: ctx.grantId,
      action: "prospects.emails_set_via_api",
      metadata: { client: ctx.client, updated: updated.length, resumed, overwrite: Boolean(input.overwrite) },
    });
  }
  return { updated: updated.length, unchanged, kept_existing: keptExisting, resumed, invalid_emails: invalid, not_found: notFound };
}

// ---------------------------------------------------------------------------
// list_templates
// ---------------------------------------------------------------------------

export const listTemplatesInput = z.object({
  kind: z.enum(["connection_request", "message", "inmail", "general"]).optional().describe("Only templates of this kind"),
  query: z.string().max(100).optional().describe("Search template names"),
  limit: z.number().int().min(1).max(200).optional().describe("Maximum results (default 100)"),
});

export async function listTemplates(ctx: Ctx, input: z.infer<typeof listTemplatesInput>) {
  let q = ctx.db
    .from("templates")
    .select("id, name, description, kind, subject, body, variations, tags, updated_at")
    .eq("workspace_id", ctx.workspaceId)
    .is("deleted_at", null);
  if (input.kind) q = q.eq("kind", input.kind);
  if (input.query) {
    const term = safeSearch(input.query);
    if (term) q = q.ilike("name", `%${term}%`);
  }
  const { data, error } = await q.order("updated_at", { ascending: false }).limit(input.limit ?? 100);
  dbError(error);
  return { templates: data ?? [] };
}
