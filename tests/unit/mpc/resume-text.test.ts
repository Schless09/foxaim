import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { emailsIn, extractResumeText, isResumeFile, tidyResumeText } from "@/lib/mpc/resume-text";

describe("resume text", () => {
  it("reads a PDF", async () => {
    const bytes = new Uint8Array(readFileSync(path.resolve(import.meta.dirname, "../../fixtures/resume.pdf")));
    const text = await extractResumeText(bytes, "Jane Doe Resume.PDF");
    expect(text).toContain("Jane Doe");
    expect(text).toContain("Senior Backend Engineer at Acme");
    expect(emailsIn(text)).toEqual(["jane.doe@example.com"]);
  });

  it("reads text, refuses other types and empty files", async () => {
    const enc = new TextEncoder();
    expect(await extractResumeText(enc.encode("Jane Doe\n\n\n\nBackend engineer, ten years of Go and Postgres."), "cv.txt")).toBe("Jane Doe\n\nBackend engineer, ten years of Go and Postgres.");
    await expect(extractResumeText(enc.encode("x"), "cv.png")).rejects.toThrow(/PDF, Word/);
    await expect(extractResumeText(enc.encode("short"), "cv.txt")).rejects.toThrow(/No text/);
    expect(isResumeFile("a.docx")).toBe(true);
    expect(isResumeFile("a.doc")).toBe(false);
    expect(tidyResumeText("a  \t b \n  c")).toBe("a b\nc");
  });
});
