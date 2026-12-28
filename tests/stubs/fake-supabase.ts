/**
 * Minimal in-memory stand-in for the supabase-js query builder, covering the
 * calls made by src/lib/prospects/ingest.ts. Not a general emulator.
 */
import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

type Row = Record<string, unknown>;
type Filter = (r: Row) => boolean;

export type FakeDb = { tables: Record<string, Row[]>; calls: { table: string; op: string }[]; client: SupabaseClient };

const UNIQUE: Record<string, string[][]> = {
  prospects: [["workspace_id", "linkedin_url_normalized"]],
  campaign_prospects: [["campaign_id", "prospect_id"]],
  prospect_custom_fields: [["prospect_id", "key"]],
  prospect_tags: [["prospect_id", "tag_id"]],
  sending_jobs: [["idempotency_key"]],
  call_scorecards: [["fathom_recording_id"]],
  fathom_webhook: [["singleton"]],
};

/** SQL ILIKE with % wildcards (case-insensitive). */
function likeMatch(value: string, pattern: string) {
  const re = new RegExp(`^${pattern.split("%").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "i");
  return re.test(value);
}

export function createFakeDb(seed: Record<string, Row[]> = {}): FakeDb {
  const tables: Record<string, Row[]> = {};
  for (const [k, v] of Object.entries(seed)) tables[k] = v.map((r) => ({ ...r }));
  const calls: FakeDb["calls"] = [];
  const t = (name: string) => (tables[name] ??= []);

  function builder(table: string) {
    const filters: Filter[] = [];
    let op: "select" | "insert" | "update" | "upsert" | "delete" = "select";
    let payload: Row[] = [];
    let patch: Row = {};
    let upsertOpts: { onConflict?: string; ignoreDuplicates?: boolean } = {};
    let cols: string[] | null = null;
    let mode: "many" | "single" | "maybeSingle" = "many";
    let countOpt: { count?: string; head?: boolean } = {};
    let orderBy: { col: string; asc: boolean } | null = null;
    let limitN: number | null = null;

    // "*" keeps every column; an embed like "prospects(first_name, last_name)" returns the row's seeded "prospects" value.
    const project = (r: Row) => {
      if (!cols) return { ...r };
      const out: Row = cols.includes("*") ? { ...r } : {};
      for (const c of cols) {
        if (c === "*") continue;
        const embed = c.match(/^(?:\w+:)?(\w+)(?:!\w+)?\(/);
        const key = embed ? embed[1] : c;
        out[key] = r[key] ?? null;
      }
      return out;
    };

    function run(): { data: unknown; error: { message: string; code?: string } | null; count?: number | null } {
      calls.push({ table, op });
      let out: Row[] = [];
      if (op === "select") out = t(table).filter((r) => filters.every((f) => f(r)));
      else if (op === "delete") {
        out = t(table).filter((r) => filters.every((f) => f(r)));
        tables[table] = t(table).filter((r) => !out.includes(r));
      } else if (op === "update") {
        out = t(table).filter((r) => filters.every((f) => f(r)));
        for (const r of out) Object.assign(r, patch);
      } else {
        const keys = op === "upsert" && upsertOpts.onConflict ? [upsertOpts.onConflict.split(",")] : (UNIQUE[table] ?? []);
        for (const raw of payload) {
          const row: Row = { id: randomUUID(), deleted_at: null, ...raw };
          const clash = t(table).find((e) => keys.some((k) => k.every((c) => e[c] === row[c])));
          if (clash) {
            if (op === "insert") return { data: null, error: { message: "duplicate key", code: "23505" } };
            if (!upsertOpts.ignoreDuplicates) {
              Object.assign(clash, raw);
              out.push(clash);
            }
            continue;
          }
          t(table).push(row);
          out.push(row);
        }
      }
      if (orderBy) {
        const { col, asc } = orderBy;
        out = [...out].sort((a, b) => (String(a[col]) < String(b[col]) ? -1 : String(a[col]) > String(b[col]) ? 1 : 0) * (asc ? 1 : -1));
      }
      const count = out.length;
      if (limitN !== null) out = out.slice(0, limitN);
      const data = out.map(project);
      if (countOpt.count) return { data: countOpt.head ? null : data, error: null, count };
      if (mode === "many") return { data, error: null };
      if (data.length > 1) return { data: null, error: { message: "multiple rows" } };
      if (mode === "single" && data.length === 0) return { data: null, error: { message: "no rows" } };
      return { data: data[0] ?? null, error: null };
    }

    const b = {
      select(c?: string, o: { count?: string; head?: boolean } = {}) {
        cols = c && c !== "*" ? splitTopLevel(c) : null;
        countOpt = o;
        return b;
      },
      order(col: string, o: { ascending?: boolean } = {}) {
        orderBy = { col, asc: o.ascending !== false };
        return b;
      },
      limit(n: number) {
        limitN = n;
        return b;
      },
      lt(c: string, v: string) {
        filters.push((r) => r[c] != null && String(r[c]) < v);
        return b;
      },
      gt(c: string, v: string | number) {
        filters.push((r) => r[c] != null && (typeof v === "number" ? Number(r[c]) > v : String(r[c]) > v));
        return b;
      },
      not(c: string, op: string, v: unknown) {
        if (op === "is" && v === null) filters.push((r) => r[c] != null);
        return b;
      },
      neq(c: string, v: unknown) {
        filters.push((r) => r[c] !== v);
        return b;
      },
      insert(rows: Row | Row[]) {
        op = "insert";
        payload = Array.isArray(rows) ? rows : [rows];
        return b;
      },
      upsert(rows: Row | Row[], o: typeof upsertOpts = {}) {
        op = "upsert";
        payload = Array.isArray(rows) ? rows : [rows];
        upsertOpts = o;
        return b;
      },
      delete() {
        op = "delete";
        return b;
      },
      update(p: Row) {
        op = "update";
        patch = p;
        return b;
      },
      eq(c: string, v: unknown) {
        filters.push((r) => r[c] === v);
        return b;
      },
      gte(c: string, v: string | number) {
        filters.push((r) => r[c] != null && (r[c] as string | number) >= v);
        return b;
      },
      lte(c: string, v: string | number) {
        filters.push((r) => r[c] != null && (r[c] as string | number) <= v);
        return b;
      },
      is(c: string, v: unknown) {
        filters.push((r) => (r[c] ?? null) === v);
        return b;
      },
      in(c: string, vs: unknown[]) {
        filters.push((r) => vs.includes(r[c]));
        return b;
      },
      ilike(c: string, v: string) {
        filters.push((r) => likeMatch(String(r[c] ?? ""), v));
        return b;
      },
      /** Supports "col.ilike.pattern,col2.eq.value,col3.gte.value,col4.lt.value,col5.is.null" lists. */
      or(expr: string) {
        const parts = expr.split(",").map((p) => {
          const [col, op, ...rest] = p.split(".");
          return { col, op, val: rest.join(".") };
        });
        filters.push((r) => parts.some(({ col, op, val }) => (op === "ilike" ? likeMatch(String(r[col] ?? ""), val) : op === "eq" ? String(r[col]) === val : op === "gte" ? r[col] != null && String(r[col]) >= val : op === "lt" ? r[col] != null && String(r[col]) < val : op === "is" && val === "null" ? r[col] == null : false)));
        return b;
      },
      single() {
        mode = "single";
        return b;
      },
      maybeSingle() {
        mode = "maybeSingle";
        return b;
      },
      then<T>(resolve: (v: ReturnType<typeof run>) => T, reject?: (e: unknown) => T) {
        try {
          return Promise.resolve(resolve(run()));
        } catch (e) {
          return reject ? Promise.resolve(reject(e)) : Promise.reject(e);
        }
      },
    };
    return b;
  }

  const client = { from: (table: string) => builder(table) } as unknown as SupabaseClient;
  return { tables, calls, client };
}

/** Splits a select list on commas outside parentheses. */
function splitTopLevel(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
