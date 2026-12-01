import { describe, expect, it } from "vitest";
import { parseLinkedInProfileUrl } from "@/lib/prospects/linkedin-url";
import { buildImportPlan, parseCsv, suggestMapping } from "@/lib/prospects/csv-import";

describe("LinkedIn URL normalization", () => {
  it.each([
    ["https://www.linkedin.com/in/John-Doe/", "https://www.linkedin.com/in/john-doe"],
    ["linkedin.com/in/john-doe?utm=1", "https://www.linkedin.com/in/john-doe"],
    ["http://fr.linkedin.com/in/john-doe/details/experience", "https://www.linkedin.com/in/john-doe"],
    ["https://www.linkedin.com/in/j%C3%B6rg-m%C3%BCller", "https://www.linkedin.com/in/jörg-müller"],
  ])("%s", (input, expected) => {
    const r = parseLinkedInProfileUrl(input);
    expect(r.ok && r.normalized).toBe(expected);
  });

  it.each(["", "not a url", "https://example.com/in/john", "https://www.linkedin.com/company/acme", "https://www.linkedin.com/in/"])(
    "rejects %s",
    (input) => expect(parseLinkedInProfileUrl(input).ok).toBe(false),
  );
});

describe("CSV import", () => {
  const csv = `First Name,Last Name,LinkedIn URL,Company,Title,Email,Favorite Tool
Ana,Lee,https://www.linkedin.com/in/ana-lee,Acme,CTO,ana@acme.com,Figma
Bob,Ray,linkedin.com/in/ANA-LEE/,Beta,CEO,,Notion
Cy,Ng,https://example.com/x,Gamma,VP,,
Di,Oz,https://www.linkedin.com/in/di-oz,Delta,COO,not-an-email,
Ed,Po,https://www.linkedin.com/in/ed-po,Eps,CMO,,Linear`;

  it("suggests a mapping including custom fields", () => {
    const { headers } = parseCsv(csv);
    expect(suggestMapping(headers)).toEqual({
      "First Name": "first_name", "Last Name": "last_name", "LinkedIn URL": "linkedin_url",
      Company: "company", Title: "job_title", Email: "email", "Favorite Tool": "custom:favorite_tool",
    });
  });

  it("validates, dedupes and reports errors", () => {
    const { headers, rows } = parseCsv(csv);
    const plan = buildImportPlan(rows, suggestMapping(headers));
    expect(plan.total).toBe(5);
    expect(plan.valid.map((v) => v.public_identifier)).toEqual(["ana-lee", "ed-po"]);
    expect(plan.valid[0].custom).toEqual({ favorite_tool: "Figma" });
    expect(plan.duplicatesInFile).toEqual([{ row: 3, linkedin_url: "https://www.linkedin.com/in/ana-lee" }]);
    expect(plan.errors.map((e) => e.row)).toEqual([4, 5]);
  });

  it("requires a LinkedIn URL mapping", () => {
    const plan = buildImportPlan([{ a: "x" }], { a: "first_name" });
    expect(plan.valid).toHaveLength(0);
    expect(plan.errors[0].error).toMatch(/LinkedIn URL/);
  });
});
