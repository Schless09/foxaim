/**
 * Postgres harness for schema/RLS/engine integration tests.
 * Set TEST_DATABASE_URL (e.g. postgres://postgres@localhost:54329/postgres) to enable.
 * A fresh database is created per test file and the Supabase shim + migrations applied.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import pg from "pg";

export const DB_URL = process.env.TEST_DATABASE_URL;
export const dbEnabled = Boolean(DB_URL);

export async function createTestDatabase(name: string) {
  const admin = new pg.Client({ connectionString: DB_URL });
  await admin.connect();
  const db = `foxaim_${name}_${process.pid}`;
  await admin.query(`drop database if exists ${db}`);
  await admin.query(`create database ${db}`);
  await admin.end();

  const url = new URL(DB_URL!);
  url.pathname = `/${db}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 10 });
  const root = path.resolve(__dirname, "../../supabase");
  await pool.query(readFileSync(path.join(root, "tests/supabase_shim.sql"), "utf8"));
  for (const f of readdirSync(path.join(root, "migrations")).sort()) {
    await pool.query(readFileSync(path.join(root, "migrations", f), "utf8"));
  }
  return {
    pool,
    async drop() {
      await pool.end();
      const a = new pg.Client({ connectionString: DB_URL });
      await a.connect();
      await a.query(`drop database if exists ${db}`);
      await a.end();
    },
  };
}

/** Run queries as an authenticated Supabase user (RLS enforced). */
export async function asUser<T>(pool: pg.Pool, userId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("select set_config('request.jwt.claim.sub', $1, true)", [userId]);
    await c.query("set local role authenticated");
    const r = await fn(c);
    await c.query("commit");
    return r;
  } catch (e) {
    await c.query("rollback");
    throw e;
  } finally {
    c.release();
  }
}

export async function createUser(pool: pg.Pool, email: string): Promise<string> {
  const r = await pool.query("insert into auth.users (email) values ($1) returning id", [email]);
  return r.rows[0].id;
}
