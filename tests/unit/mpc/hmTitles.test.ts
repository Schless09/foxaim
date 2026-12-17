import { describe, expect, it } from "vitest";
import {
  mpcHeadcount,
  mpcHmEmployerDomain,
  mpcHmKey,
  mpcHmTitleScore,
  mpcJobDesk,
  mpcLinkedinSlug,
  mpcPickHiringManagers,
} from "@/lib/mpc/hmTitles";

const backendIc = { family: "software_backend", track: "ic" as const };
const person = (slug: string, title: string) => ({ slug, full_name: slug.replace(/-/g, " "), title });

describe("hiring manager titles", () => {
  it("an engineering manager is first for an IC engineer at a mid-size company", () => {
    const picks = mpcPickHiringManagers(
      [
        person("cto", "CTO"),
        person("em", "Engineering Manager, Backend"),
        person("rec", "Technical Recruiter"),
        person("vps", "VP Sales"),
        person("swe", "Senior Software Engineer"),
        person("intern", "Engineering Manager Intern"),
        person("dir", "Director of Engineering"),
      ],
      backendIc,
      300,
    );
    expect(picks.map((p) => p.slug)).toEqual(["em", "dir", "cto"]);
  });

  it("at a small company the CTO and founders hire directly", () => {
    const picks = mpcPickHiringManagers([person("em", "Engineering Manager"), person("cto", "Co-Founder & CTO"), person("ceo", "CEO")], backendIc, 30);
    expect(picks[0].slug).toBe("cto");
    expect(picks.map((p) => p.slug)).toContain("ceo");
  });

  it("a manager role looks one level up", () => {
    const desk = { family: "software_general", track: "manager" as const };
    expect(mpcHmTitleScore("Director of Engineering", desk, 500)).toBeGreaterThan(mpcHmTitleScore("Engineering Manager", desk, 500));
  });

  it("keeps people outside the function out", () => {
    for (const title of ["Head of Talent", "Account Executive", "VP Marketing", "Former Engineering Manager", "Software Engineer"]) {
      expect(mpcHmTitleScore(title, backendIc, 300)).toBe(0);
    }
    // But the talent desk wants exactly those.
    expect(mpcHmTitleScore("Head of Talent", { family: "talent_acquisition", track: "ic" }, 300)).toBeGreaterThan(0);
  });

  it("a data role takes data and engineering leaders", () => {
    const desk = { family: "data_engineering", track: "ic" as const };
    expect(mpcHmTitleScore("Head of Data", desk, 300)).toBeGreaterThan(0);
    expect(mpcHmTitleScore("Data Engineering Manager", desk, 300)).toBeGreaterThan(mpcHmTitleScore("Head of Product", desk, 300));
  });

  it("reads slugs, headcounts and employer domains", () => {
    expect(mpcLinkedinSlug("https://www.linkedin.com/in/Jane-Doe-123/?x=1")).toBe("jane-doe-123");
    expect(mpcLinkedinSlug("https://example.com/jane")).toBe("");
    expect(mpcHeadcount("11-50 employees")).toBe(50);
    expect(mpcHeadcount("")).toBeNull();
    expect(mpcHmEmployerDomain("https://www.Acme.com/careers")).toBe("acme.com");
    expect(mpcHmEmployerDomain("boards.greenhouse.io")).toBe("");
    expect(mpcHmEmployerDomain("careers.roblox.com")).toBe("roblox.com");
  });

  it("a job's desk comes from its search, or its title for a title search", () => {
    const searches = new Map([
      ["s1", { role_kind: "family", role_family: "software_backend", role_track: "ic" as const }],
      ["s2", { role_kind: "title", role_family: "", role_track: "manager" as const }],
    ]);
    expect(mpcJobDesk({ title: "Whatever", search_id: "s1" }, searches)).toEqual({ family: "software_backend", track: "ic" });
    expect(mpcJobDesk({ title: "Data Engineer", search_id: "s2" }, searches).track).toBe("manager");
    expect(mpcHmKey({ title: "x", company_domain: "acme.com", search_id: "s1" }, searches)).toBe("acme.com|software_backend:ic");
    expect(mpcHmKey({ title: "x", company_domain: "", search_id: "s1" }, searches)).toBe("");
  });
});
