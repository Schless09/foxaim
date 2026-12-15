import "server-only";
/** Resume files to plain text: PDF (unpdf, no native deps), Word (.docx via mammoth) and .txt. */

export const RESUME_EXTENSIONS = ["pdf", "docx", "txt"] as const;
export const RESUME_MAX_BYTES = 10 * 1024 * 1024;

export class ResumeFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResumeFileError";
  }
}

export function resumeExtension(filename: string): string {
  const i = filename.lastIndexOf(".");
  return i < 0 ? "" : filename.slice(i + 1).trim().toLowerCase();
}

export function isResumeFile(filename: string): boolean {
  return (RESUME_EXTENSIONS as readonly string[]).includes(resumeExtension(filename));
}

/** Collapses the spacing PDFs come out with, keeps line breaks. */
export function tidyResumeText(text: string): string {
  return text
    .replace(/\r/g, "")
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function extractResumeText(bytes: Uint8Array, filename: string): Promise<string> {
  if (bytes.byteLength > RESUME_MAX_BYTES) throw new ResumeFileError("That file is over 10 MB.");
  const ext = resumeExtension(filename);
  let text: string;
  if (ext === "txt") text = new TextDecoder().decode(bytes);
  else if (ext === "pdf") {
    const { extractText, getDocumentProxy } = await import("unpdf");
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    text = (await extractText(pdf, { mergePages: true })).text;
  } else if (ext === "docx") {
    const mammoth = await import("mammoth");
    text = (await mammoth.extractRawText({ buffer: Buffer.from(bytes) })).value;
  } else throw new ResumeFileError("Use a PDF, Word (.docx) or text file.");
  const tidy = tidyResumeText(text ?? "");
  if (tidy.length < 40) throw new ResumeFileError("No text found in that file. If it's a scanned PDF, paste the text instead.");
  return tidy.slice(0, 60_000);
}

/** Emails written in the resume, lowercased. */
export function emailsIn(text: string): string[] {
  return [...new Set((text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) ?? []).map((e) => e.toLowerCase()))];
}
