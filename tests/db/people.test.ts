import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { asUser, createTestDatabase, createUser, dbEnabled } from "./harness";

describe.skipIf(!dbEnabled)("people: one record per LinkedIn member across a company's workspaces", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  let company: string, recruitcha: string, client: string, other: string, user: string;

  beforeAll(async () => {
    db = await createTestDatabase("people");
    pool = db.pool;
    user = await createUser(pool, "andy@x.com");
    const r = (await asUser(pool, user, (c) => c.query("select create_company('Recruitcha') as r"))).rows[0].r;
    company = r.company_id;
    recruitcha = r.workspace_id;
    client = (await asUser(pool, user, (c) => c.query("select create_workspace($1, 'Healthleap') as id", [company]))).rows[0].id;
    const outsider = await createUser(pool, "o@y.com");
    other = (await asUser(pool, outsider, (c) => c.query("select create_company('Other agency') as r"))).rows[0].r.workspace_id;
  });
  afterAll(async () => db?.drop());

  const addProspect = async (ws: string, slug: string, providerId: string | null = null, extra: Record<string, unknown> = {}) => {
    const cols = ["workspace_id", "linkedin_url", "linkedin_url_normalized", "public_identifier", "provider_id", "first_name", ...Object.keys(extra)];
    const vals = [ws, `https://www.linkedin.com/in/${slug}`, `https://www.linkedin.com/in/${slug}`, slug, providerId, "Alex", ...Object.values(extra)];
    return (await pool.query(`insert into prospects (${cols.join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")}) returning id, person_id, do_not_contact`, vals)).rows[0] as { id: string; person_id: string; do_not_contact: boolean };
  };

  it("links the same member in two workspaces to one person, never across companies", async () => {
    const a = await addProspect(recruitcha, "alex-m");
    const b = await addProspect(client, "Alex-M"); // case doesn't matter
    const c = await addProspect(other, "alex-m");
    expect(a.person_id).toBeTruthy();
    expect(b.person_id).toBe(a.person_id);
    expect(c.person_id).not.toBe(a.person_id);
    const p = (await pool.query("select company_id, first_name from people where id = $1", [a.person_id])).rows[0];
    expect(p).toMatchObject({ company_id: company, first_name: "Alex" });
  });

  it("matches on the LinkedIn member id when the vanity URL changed, and learns ids later", async () => {
    const a = await addProspect(recruitcha, "sam-old", "ACoSam");
    const b = await addProspect(client, "sam-new", "ACoSam");
    expect(b.person_id).toBe(a.person_id);
    const c = await addProspect(recruitcha, "jo-k");
    await pool.query("update prospects set provider_id = 'ACoJo' where id = $1", [c.id]);
    expect((await pool.query("select provider_id from people where id = $1", [c.person_id])).rows[0].provider_id).toBe("ACoJo");
    const d = await addProspect(client, "jo-renamed", "ACoJo");
    expect(d.person_id).toBe(c.person_id);
  });

  it("asking to stop in one workspace suppresses the person in every workspace, including later prospects", async () => {
    const a = await addProspect(recruitcha, "riley");
    const b = await addProspect(client, "riley");
    const o = await addProspect(other, "riley");
    await pool.query("update prospects set do_not_contact = true, do_not_contact_at = now(), do_not_contact_reason = 'Asked to stop (linkedin reply)' where id = $1", [b.id]);
    const rows = (await pool.query("select id, do_not_contact, do_not_contact_reason from prospects where id = any($1)", [[a.id, b.id, o.id]])).rows;
    const by = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(by[a.id]).toMatchObject({ do_not_contact: true, do_not_contact_reason: "Suppressed everywhere: Asked to stop (linkedin reply)" });
    expect(by[o.id].do_not_contact).toBe(false); // another company is unaffected
    expect((await pool.query("select suppressed, suppressed_workspace_id from people where id = $1", [a.person_id])).rows[0]).toMatchObject({ suppressed: true, suppressed_workspace_id: client });
    const ws3 = (await asUser(pool, user, (c) => c.query("select create_workspace($1, 'Procense') as id", [company]))).rows[0].id;
    const later = await addProspect(ws3, "riley");
    expect(later.do_not_contact).toBe(true);
  });

  it("people are not readable by app users directly", async () => {
    await expect(asUser(pool, user, (c) => c.query("select id from people"))).rejects.toThrow(/permission/);
  });

  it("relationship memory lives on the person, service role only, and checks its values", async () => {
    const a = await addProspect(recruitcha, "mem-1");
    await pool.query("insert into person_facts (person_id, company_id, kind, statement, certainty, source, workspace_id, prospect_id) values ($1,$2,'job_search','Not looking until March','confirmed','reply',$3,$4)", [a.person_id, company, recruitcha, a.id]);
    await expect(pool.query("insert into person_facts (person_id, company_id, kind, statement, certainty, source) values ($1,$2,'gossip','x','confirmed','reply')", [a.person_id, company])).rejects.toThrow(/check/);
    await expect(asUser(pool, user, (c) => c.query("select id from person_facts"))).rejects.toThrow(/permission/);
    expect((await pool.query("select count(*)::int as n from reply_classifications where memory_at is null")).rows[0].n).toBe(0);
  });
});
