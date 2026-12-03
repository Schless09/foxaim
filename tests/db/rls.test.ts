import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { asUser, createTestDatabase, createUser, dbEnabled } from "./harness";

describe.skipIf(!dbEnabled)("tenant isolation & RLS", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  let alice: string, bob: string, viewer: string, member: string;
  let wsA: string, wsB: string, companyA: string;
  let accountA: string, accountB: string;

  beforeAll(async () => {
    db = await createTestDatabase("rls");
    pool = db.pool;
    alice = await createUser(pool, "alice@a.com");
    bob = await createUser(pool, "bob@b.com");
    viewer = await createUser(pool, "viewer@a.com");
    member = await createUser(pool, "member@a.com");
    const a = await asUser(pool, alice, (c) => c.query("select create_company('Acme') as r"));
    const b = await asUser(pool, bob, (c) => c.query("select create_company('Beta') as r"));
    wsA = a.rows[0].r.workspace_id;
    companyA = a.rows[0].r.company_id;
    wsB = b.rows[0].r.workspace_id;
    // memberships set up by the server (service role)
    await pool.query("insert into company_members (company_id, user_id, role) values ($1,$2,'member'),($1,$3,'member')", [companyA, viewer, member]);
    await pool.query("insert into workspace_members (workspace_id, user_id, role) values ($1,$2,'viewer'),($1,$3,'member')", [wsA, viewer, member]);
    accountA = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, status) values ($1,'acc_a','running') returning id", [wsA])).rows[0].id;
    accountB = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, status) values ($1,'acc_b','running') returning id", [wsB])).rows[0].id;
  });
  afterAll(async () => db?.drop());

  it("users only see their own tenants", async () => {
    const ws = await asUser(pool, alice, (c) => c.query("select id from workspaces"));
    expect(ws.rows.map((r) => r.id)).toEqual([wsA]);
    const acc = await asUser(pool, bob, (c) => c.query("select id from linkedin_accounts"));
    expect(acc.rows.map((r) => r.id)).toEqual([accountB]);
  });

  it("blocks inserting rows into another tenant's workspace", async () => {
    await expect(
      asUser(pool, bob, (c) => c.query("insert into prospects (workspace_id, linkedin_url, linkedin_url_normalized) values ($1,'x','x')", [wsA])),
    ).rejects.toThrow(/row-level security/);
  });

  it("blocks cross-tenant references even for writers (composite FKs)", async () => {
    const camp = await asUser(pool, bob, (c) => c.query("insert into campaigns (workspace_id, name) values ($1,'B camp') returning id", [wsB]));
    await expect(
      asUser(pool, bob, (c) =>
        c.query("insert into campaign_senders (workspace_id, campaign_id, account_id) values ($1,$2,$3)", [wsB, camp.rows[0].id, accountA]),
      ),
    ).rejects.toThrow(/foreign key/);
  });

  it("updates to foreign rows silently affect nothing (no IDOR)", async () => {
    const p = (await pool.query("insert into prospects (workspace_id, linkedin_url, linkedin_url_normalized) values ($1,'i','idor/a') returning id", [wsA])).rows[0].id;
    const r = await asUser(pool, bob, (c) => c.query("update prospects set company = 'x' where id = $1", [p]));
    expect(r.rowCount).toBe(0);
  });

  it("enforces role hierarchy: viewers read-only, members cannot manage campaigns", async () => {
    const seen = await asUser(pool, viewer, (c) => c.query("select id from linkedin_accounts"));
    expect(seen.rows).toHaveLength(1);
    await expect(
      asUser(pool, viewer, (c) => c.query("insert into templates (workspace_id, name, body) values ($1,'t','x')", [wsA])),
    ).rejects.toThrow(/row-level security/);
    await asUser(pool, member, (c) => c.query("insert into templates (workspace_id, name, body) values ($1,'t','x')", [wsA]));
    await expect(
      asUser(pool, member, (c) => c.query("insert into campaigns (workspace_id, name) values ($1,'c')", [wsA])),
    ).rejects.toThrow(/row-level security/);
    const upd = await asUser(pool, member, (c) => c.query("update campaigns set name = 'x' where workspace_id = $1", [wsA]));
    expect(upd.rowCount).toBe(0);
  });

  it("prevents privilege escalation", async () => {
    await expect(
      asUser(pool, member, (c) => c.query("update workspace_members set role = 'owner' where user_id = $1", [member])),
    ).resolves.toMatchObject({ rowCount: 0 });
    await expect(
      asUser(pool, member, (c) => c.query("insert into workspace_members (workspace_id, user_id, role) values ($1,$2,'admin')", [wsA, bob])),
    ).rejects.toThrow(/row-level security/);
  });

  it("company admins implicitly administer all company workspaces", async () => {
    const ws2 = await asUser(pool, alice, (c) => c.query("select create_workspace($1, 'Second') as id", [companyA]));
    const seen = await asUser(pool, alice, (c) => c.query("select id from workspaces order by created_at"));
    expect(seen.rows.map((r) => r.id)).toContain(ws2.rows[0].id);
    await expect(asUser(pool, bob, (c) => c.query("select create_workspace($1, 'Hack')", [companyA]))).rejects.toThrow(/forbidden/);
  });

  it("server-only tables are not writable by users", async () => {
    await expect(
      asUser(pool, alice, (c) =>
        c.query("insert into sending_jobs (workspace_id, account_id, action, idempotency_key) values ($1,$2,'message','x')", [wsA, accountA]),
      ),
    ).rejects.toThrow(/row-level security/);
    await expect(asUser(pool, alice, (c) => c.query("insert into linkedin_accounts (workspace_id, unipile_account_id) values ($1,'acc_x')", [wsA]))).rejects.toThrow(/permission denied/);
    await expect(asUser(pool, alice, (c) => c.query("select engine_claim_job(gen_random_uuid())"))).rejects.toThrow(/permission denied/);
  });

  it("notifications are private to each user", async () => {
    await pool.query("insert into notifications (workspace_id, user_id, kind, title) values ($1,$2,'x','for alice'),($1,$3,'x','for member')", [wsA, alice, member]);
    const r = await asUser(pool, member, (c) => c.query("select title from notifications"));
    expect(r.rows.map((x) => x.title)).toEqual(["for member"]);
  });

  it("invitations must be accepted by the invited email", async () => {
    await pool.query(
      "insert into invitations (company_id, workspace_id, email, token_hash) values ($1,$2,'bob@b.com', encode(sha256(convert_to('tok123','UTF8')),'hex'))",
      [companyA, wsA],
    );
    await expect(asUser(pool, member, (c) => c.query("select accept_invitation('tok123')"))).rejects.toThrow(/different email/);
    await asUser(pool, bob, (c) => c.query("select accept_invitation('tok123')"));
    const ws = await asUser(pool, bob, (c) => c.query("select id from workspaces order by created_at"));
    expect(ws.rows.map((r) => r.id)).toContain(wsA);
    await expect(asUser(pool, bob, (c) => c.query("select accept_invitation('tok123')"))).rejects.toThrow(/invalid or expired/);
  });
  it("engine-owned account state is not writable by any user, even owners", async () => {
    // Pacing, health and removal state feed the safety gate: only the service role may change them.
    await expect(
      asUser(pool, alice, (c) => c.query("update linkedin_accounts set status = 'running', next_action_at = null, burst_count = 0 where id = $1", [accountA])),
    ).rejects.toThrow(/permission denied/);
    const mailbox = (await pool.query("insert into email_accounts (workspace_id, unipile_account_id, provider, status) values ($1,'mb_a','google','disconnected') returning id", [wsA])).rows[0].id;
    // Mailbox safeguards stay editable by managers+...
    const ok = await asUser(pool, alice, (c) => c.query("update email_accounts set daily_email_limit = 10, timezone = 'Europe/Paris' where id = $1", [mailbox]));
    expect(ok.rowCount).toBe(1);
    // ...but not its health or pacing.
    await expect(
      asUser(pool, alice, (c) => c.query("update email_accounts set status = 'running', next_action_at = null where id = $1", [mailbox])),
    ).rejects.toThrow(/permission denied/);
    // Pausing is engine state too: setEmailAccountPaused writes it with the service role after its role check.
    await expect(
      asUser(pool, alice, (c) => c.query("update email_accounts set is_paused = false, paused_reason = null where id = $1", [mailbox])),
    ).rejects.toThrow(/permission denied/);
  });

  it("set-based policies keep the same visibility rules", async () => {
    // Every membership-based policy uses the set form now.
    const left = await pool.query("select count(*)::int n from pg_policies where schemaname = 'public' and (qual ~ 'has_workspace_role\\(workspace_id' or with_check ~ 'has_workspace_role\\(workspace_id')");
    expect(left.rows[0].n).toBe(0);
    // A fresh tenant (bob joined workspace A through an invitation earlier in this file).
    const carol = await createUser(pool, "carol@c.com");
    const wsC = (await asUser(pool, carol, (c) => c.query("select create_company('Gamma') as r"))).rows[0].r.workspace_id;
    await pool.query("insert into prospects (workspace_id, linkedin_url, linkedin_url_normalized) values ($1,'p','rls/p-a'),($2,'p','rls/p-c')", [wsA, wsC]);
    const seenBy = async (u: string) => (await asUser(pool, u, (c) => c.query("select workspace_id from prospects where linkedin_url_normalized like 'rls/%'"))).rows.map((r) => r.workspace_id);
    expect(await seenBy(viewer)).toEqual([wsA]);
    expect(await seenBy(carol)).toEqual([wsC]);
    expect(await seenBy(bob)).toEqual([wsA]);
    const outsider = await createUser(pool, "nobody@c.com");
    expect(await seenBy(outsider)).toEqual([]);
  });
});
