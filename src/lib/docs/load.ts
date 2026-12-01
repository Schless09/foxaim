import "server-only";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { docBySlug, extractToc, splitTitle } from "./index";

/** Reads a doc at build time (pages are statically generated). */
export async function loadDoc(slug: string) {
  const doc = docBySlug(slug);
  if (!doc) return null;
  const raw = await readFile(path.join(process.cwd(), "docs", doc.file), "utf8");
  const { title, body } = splitTitle(raw);
  return { ...doc, heading: title ?? doc.title, body, toc: extractToc(body) };
}
