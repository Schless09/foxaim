/**
 * A minimal XLSX reader, enough for the California EDD WARN report: reads a
 * sheet into rows of cell values (strings and numbers; dates stay Excel
 * serial numbers, see excelDate). No dependency: an .xlsx file is a zip of
 * XML parts, read here with node:zlib. Formulas give their cached value.
 * Pure (no I/O).
 */
import { inflateRawSync } from "node:zlib";

export type Cell = string | number | null;

/** The files in a zip archive, by name. */
export function unzip(buf: Buffer): Map<string, Buffer> {
  // End of central directory: the last 0x06054b50 within the trailing 64 KiB (comment) + 22 bytes.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("not a zip file");
  const entries = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = new Map<string, Buffer>();
  for (let n = 0; n < entries; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("bad zip central directory");
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error("bad zip local header");
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    if (method === 0) files.set(name, Buffer.from(data));
    else if (method === 8) files.set(name, inflateRawSync(data));
    // Other methods never appear in .xlsx files; skip them.
  }
  return files;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
export function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") return String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENTITIES[e] ?? m;
  });
}

/** The text of every <t> inside a fragment (rich text runs included), joined. */
const textOf = (xml: string) => [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => decodeXml(m[1])).join("");

const attr = (tag: string, name: string) => tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1] ?? null;

/** "C12" -> 2 (zero-based column). */
export function columnIndex(ref: string): number {
  const letters = ref.match(/^[A-Z]+/)?.[0] ?? "A";
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Sheet names in workbook order, each with its part path ("xl/worksheets/sheet3.xml"). */
export function sheetParts(files: Map<string, Buffer>): { name: string; path: string }[] {
  const wb = files.get("xl/workbook.xml")?.toString("utf8");
  const rels = files.get("xl/_rels/workbook.xml.rels")?.toString("utf8");
  if (!wb || !rels) throw new Error("not an xlsx workbook");
  const target = new Map<string, string>();
  for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = attr(m[0], "Id");
    const t = attr(m[0], "Target");
    if (id && t) target.set(id, t.startsWith("/") ? t.slice(1) : `xl/${t}`);
  }
  return [...wb.matchAll(/<sheet\b[^>]*>/g)]
    .map((m) => ({ name: decodeXml(attr(m[0], "name") ?? ""), path: target.get(attr(m[0], "r:id") ?? "") ?? "" }))
    .filter((s) => s.path);
}

/** Reads one sheet (by exact or trimmed, case-insensitive name) into rows. */
export function readSheet(buf: Buffer, match: (name: string) => boolean): Cell[][] {
  const files = unzip(buf);
  const sheet = sheetParts(files).find((s) => match(s.name));
  if (!sheet) throw new Error("sheet not found");
  const shared = [...(files.get("xl/sharedStrings.xml")?.toString("utf8") ?? "").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => textOf(m[1]));
  const xml = files.get(sheet.path)?.toString("utf8");
  if (!xml) throw new Error(`missing ${sheet.path}`);
  const rows: Cell[][] = [];
  for (const r of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const rowNo = Number(attr(r[1], "r")) || rows.length + 1;
    const row: Cell[] = [];
    for (const c of (r[2] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = attr(c[1], "r");
      const col = ref ? columnIndex(ref) : row.length;
      const type = attr(c[1], "t");
      const body = c[2] ?? "";
      const v = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];
      let value: Cell = null;
      if (type === "s") value = v !== undefined ? (shared[Number(v)] ?? null) : null;
      else if (type === "inlineStr") value = textOf(body);
      else if (type === "str" || type === "e") value = v !== undefined ? decodeXml(v) : null;
      else if (type === "b") value = v === undefined ? null : v === "1" ? "TRUE" : "FALSE";
      else if (v !== undefined) value = Number.isFinite(Number(v)) ? Number(v) : decodeXml(v);
      row[col] = value;
    }
    for (let i = 0; i < row.length; i++) if (row[i] === undefined) row[i] = null;
    rows[rowNo - 1] = row;
  }
  for (let i = 0; i < rows.length; i++) if (!rows[i]) rows[i] = [];
  return rows;
}

/** An Excel date serial (1900 system) as YYYY-MM-DD; strings like 12/16/2026 or 2026-12-16 are read too. */
export function excelDate(v: Cell): string | null {
  if (typeof v === "number" && v > 0) return new Date(Math.round((v - 25569) * 86400_000)).toISOString().slice(0, 10);
  if (typeof v === "string") {
    const s = v.trim();
    const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
    if (us) {
      const y = us[3].length === 2 ? 2000 + Number(us[3]) : Number(us[3]);
      return `${y}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}`;
    }
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  }
  return null;
}
