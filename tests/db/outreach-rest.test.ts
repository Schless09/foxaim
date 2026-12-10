import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { asUser, createTestDatabase, createUser, dbEnabled } from "./harness";

describe.skipIf(!dbEnabled)("rules before RecruiterBrain: outreach rest and live conversations", () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let pool: pg.Pool;
  let recruitcha: string, client: string, andy: string, nirat: string;
  let n = 0;

  beforeAll(async () => {
    db = await createTestDatabase("outreach_rest");
    pool = db.pool;
    const user = await createUser(pool, "andy@x.com");
    const r = (await asUser(pool, user, (c) => c.query("select create_company('Recruitcha') as r"))).rows[0].r;
    recruitcha = r.workspace_id;
    client = (await asUser(pool, user, (c) => c.query("select create_workspace($1, 'Procense') as id", [r.company_id]))).rows[0].id;
    andy = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, status, display_name) values ($1,'acc_andy','running','Andy') returning id", [recruitcha])).rows[0].id;
    nirat = (await pool.query("insert into linkedin_accounts (workspace_id, unipile_account_id, status, display_name) values ($1,'acc_nirat','running','Nirat') returning id", [client])).rows[0].id;
  });
  afterAll(async () => db?.drop());

  const person = async (slug: string) => {
    const add = async (ws: string) =>
      (await pool.query("insert into prospects (workspace_id, linkedin_url, linkedin_url_normalized, public_identifier) values ($1,$2,$2,$3) returning id", [ws, `https://www.linkedin.com/in/${slug}`, slug])).rows[0].id as string;
    return { here: await add(recruitcha), there: await add(client) };
  };
  const conversation = async (ws: string, acc: string, prospect: string) =>
    (await pool.query("insert into conversations (workspace_id, account_id, attendee_provider_id, prospect_id) values ($1,$2,$3,$4) returning id", [ws, acc, `ACo${n++}`, prospect])).rows[0].id as string;
  const say = async (ws: string, acc: string, conv: string, direction: "inbound" | "outbound", daysAgo: number) =>
    pool.query("insert into messages (workspace_id, conversation_id, account_id, direction, body, sent_at) values ($1,$2,$3,$4,'hi', now() - make_interval(days => $5))", [ws, conv, acc, direction, daysAgo]);
  const rest = async (prospect: string) => (await pool.query("select person_outreach_rest($1) as r", [prospect])).rows[0].r;

  it("rests a person for 90 days after 3 unanswered messages, counted across workspaces", async () => {
    const p = await person("quiet-one");
    const a = await conversation(recruitcha, andy, p.here);
    const b = await conversation(client, nirat, p.there);
    await say(recruitcha, andy, a, "outbound", 20);
    await say(client, nirat, b, "outbound", 10);
    expect(await rest(p.there)).toMatchObject({ resting: false, unanswered: 2 });
    await say(recruitcha, andy, a, "outbound", 5);
    const r = await rest(p.there);
    expect(r).toMatchObject({ resting: true, unanswered: 3, days: 90 });
    expect(Math.round((new Date(r.until).getTime() - Date.now()) / 86400_000)).toBe(85);
  });

  it("anything they write resets the count: a two-way conversation never rests anyone", async () => {
    const p = await person("chatty");
    const a = await conversation(recruitcha, andy, p.here);
    for (const d of [30, 25, 20]) await say(recruitcha, andy, a, "outbound", d);
    await say(recruitcha, andy, a, "inbound", 15);
    await say(recruitcha, andy, a, "outbound", 14);
    expect(await rest(p.there)).toMatchObject({ resting: false, unanswered: 1 });
  });

  it("5 unanswered rest them for 180 days, and emails and invitation notes count too", async () => {
    const p = await person("very-quiet");
    const a = await conversation(recruitcha, andy, p.here);
    for (const d of [200, 190, 180]) await say(recruitcha, andy, a, "outbound", d);
    const job = (action: string, note: string | null, daysAgo: number) =>
      pool.query("insert into sending_jobs (workspace_id, account_id, action, idempotency_key, prospect_id, status, rendered_message, claimed_at) values ($1,$2,$3,$4,$5,'succeeded',$6, now() - make_interval(days => $7))", [client, nirat, action, `k${n++}`, p.there, note, daysAgo]);
    await job("connection_request", null, 170); // a blank invitation isn't a message
    expect(await rest(p.there)).toMatchObject({ resting: false, unanswered: 3 }); // 90 days after the last: over
    await job("connection_request", "Hi Alex, would love to connect", 160);
    await job("email", null, 150);
    expect(await rest(p.there)).toMatchObject({ resting: true, unanswered: 5, days: 180 });
  });

  it("finds a live conversation in another workspace, never this one", async () => {
    const p = await person("talking");
    const a = await conversation(recruitcha, andy, p.here);
    await say(recruitcha, andy, a, "inbound", 3);
    const live = (await pool.query("select person_live_elsewhere($1, $2) as r", [p.there, client])).rows[0].r;
    expect(live).toMatchObject({ workspace_id: recruitcha, workspace_name: "Main workspace", account_name: "Andy", prospect_id: p.here });
    expect((await pool.query("select person_live_elsewhere($1, $2) as r", [p.here, recruitcha])).rows[0].r).toBeNull();
    const old = await person("talked-long-ago");
    await say(recruitcha, andy, await conversation(recruitcha, andy, old.here), "inbound", 45);
    expect((await pool.query("select person_live_elsewhere($1, $2) as r", [old.there, client])).rows[0].r).toBeNull();
  });
});
