import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { asUser, createTestDatabase, createUser, dbEnabled } from "./harness";

describe.skipIf(!dbEnabled)("network list", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  let owner: string, ws: string, other: string, andy: string;

  const relations = async (acc: string) =>
    (await pool.query("select provider_id, public_identifier, display_name, location from linkedin_relations where account_id = $1 order by provider_id", [acc])).rows;
  const list = (rows: [string, string, Record<string, string>?][]) =>
    Promise.all(
      rows.map(([pub, teammate, extra = {}]) =>
        pool.query(
          "insert into network_list (workspace_id, public_identifier, teammate_public_identifier, display_name, location, title, company_name) values ($1,$2,$3,$4,$5,$6,$7)",
          [ws, pub, teammate, extra.name ?? pub, extra.location ?? null, extra.title ?? null, extra.company ?? null],
        ),
      ),
    );

  beforeAll(async () => {
    db = await createTestDatabase("network_list");
    pool = db.pool;
    owner = await createUser(pool, "o@x.com");
    ws = (await asUser(pool, owner, (c) => c.query("select create_company('X') as r"))).rows[0].r.workspace_id;
    other = (await asUser(pool, owner, (c) => c.query("select create_company('Y') as r"))).rows[0].r.workspace_id;
    andy = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, status, display_name, public_identifier) values ($1,'u_andy','running','Andy','Andy-S') returning id", [ws])).rows[0].id;
    // Andy's bulk import already brought in someone who is not on the list, and a prospect.
    await pool.query(
      `insert into linkedin_relations (account_id, workspace_id, provider_id, public_identifier) values
       ($1,$2,'ACoIndia','india-person'), ($1,$2,'ACoProspect','prospect-person'), ($1,$2,'ACoListed','listed-real')`,
      [andy, ws],
    );
    await pool.query("insert into prospects (workspace_id, linkedin_url, linkedin_url_normalized, public_identifier) values ($1,'https://www.linkedin.com/in/prospect-person','https://www.linkedin.com/in/prospect-person','prospect-person')", [ws]);
  });
  afterAll(async () => db?.drop());

  it("is invisible to signed-in users", async () => {
    await expect(asUser(pool, owner, (c) => c.query("select * from network_list"))).rejects.toThrow(/permission denied/);
    await expect(asUser(pool, owner, (c) => c.query("select network_list_apply($1)", [ws]))).rejects.toThrow(/permission denied/);
  });

  it("does nothing for a workspace without a list", async () => {
    expect((await pool.query("select network_list_apply($1) as r", [ws])).rows[0].r).toEqual({ list: false });
    expect(await relations(andy)).toHaveLength(3);
  });

  it("loads the list for connected teammates, keeps prospects, drops everyone else and stops the bulk import", async () => {
    await list([
      ["jane", "andy-s", { name: "Jane Doe", location: "Chicago, IL", title: "VP Sales", company: "Acme" }],
      ["listed-real", "andy-s"],
      ["sam", "harrison"],
    ]);
    const r = (await pool.query("select network_list_apply($1) as r", [ws])).rows[0].r;
    expect(r).toMatchObject({ list: true, added: 1, removed: 1, accounts_marked_imported: 1 });
    expect(await relations(andy)).toEqual([
      { provider_id: "ACoListed", public_identifier: "listed-real", display_name: null, location: null }, // real id kept, no duplicate placeholder
      { provider_id: "ACoProspect", public_identifier: "prospect-person", display_name: null, location: null },
      { provider_id: "pub:jane", public_identifier: "jane", display_name: "Jane Doe", location: "Chicago, IL" },
    ]);
    expect((await pool.query("select title, company_name from profile_positions where workspace_id = $1 and provider_id = 'pub:jane'", [ws])).rows[0]).toEqual({ title: "VP Sales", company_name: "Acme" });
    expect((await pool.query("select relations_backfilled_at from linkedin_accounts where id = $1", [andy])).rows[0].relations_backfilled_at).not.toBeNull();
    expect((await pool.query("select teammate_count from network_people where workspace_id = $1 and provider_id = 'pub:jane'", [ws])).rows[0].teammate_count).toBe(1);
    // Applying again changes nothing.
    expect((await pool.query("select network_list_apply($1) as r", [ws])).rows[0].r).toMatchObject({ added: 0, removed: 0 });
  });

  it("gives a teammate the list as soon as their account is connected, and only in their workspace", async () => {
    const harrison = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, status, display_name) values ($1,'u_h','running','Harrison') returning id", [ws])).rows[0].id;
    expect(await relations(harrison)).toHaveLength(0); // LinkedIn hasn't said who they are yet
    await pool.query("update linkedin_accounts set public_identifier = 'Harrison' where id = $1", [harrison]);
    expect((await relations(harrison)).map((x) => x.provider_id)).toEqual(["pub:sam"]);
    const stranger = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, status, public_identifier) values ($1,'u_o','running','harrison') returning id", [other])).rows[0].id;
    expect(await relations(stranger)).toHaveLength(0);
  });
});
