import { describe, expect, it } from "vitest";
import { currentPosition, linkedinCompanyKey } from "@/lib/companies/experience";

const profile = (experience: unknown) => ({ specifics: { experience } }) as Parameters<typeof currentPosition>[0];

describe("currentPosition", () => {
  it("picks the most recently started current position, with its LinkedIn company page", () => {
    const p = currentPosition(
      profile([
        { job_title: "Advisor", company: { name: "Old Board", public_identifier: "oldboard" }, started_on: "2019-01", ended_on: null },
        { job_title: "VP Sales", company: { name: "Stripe", id: "2135371", public_identifier: "Stripe", profile_url: "https://www.linkedin.com/company/stripe/" }, started_on: { year: 2024, month: 3 }, ended_on: null },
        { job_title: "AE", company: { name: "Google" }, started_on: "2018-01", ended_on: "2024-02" },
        { job_title: "SDR", company: { name: "Google" }, started_on: "2016-01", ended_on: "2017-12" },
        { job_title: "Intern", company: { name: "Meta" }, started_on: "2015-06", ended_on: { year: 2015, month: 9 } },
      ]),
    );
    expect(p).toEqual({
      title: "VP Sales", companyName: "Stripe", companyLinkedinKey: "stripe", companyLinkedinId: "2135371",
      companyLinkedinUrl: "https://www.linkedin.com/company/stripe/", pastCompanies: ["Google", "Meta"],
    });
  });

  it("reads Unipile's month/day/year dates when picking the current position", () => {
    const p = currentPosition(profile([
      { job_title: "Advisor", company: { name: "Old Board" }, started_on: "01/01/2019", ended_on: null },
      { job_title: "MTS", company: { name: "Mithril" }, started_on: "10/01/2026", ended_on: null },
    ]));
    expect(p?.companyName).toBe("Mithril");
  });
  it("reads a numeric slug or URL as the company id", () => {
    expect(currentPosition(profile([{ job_title: "CTO", company: { name: "StoneX", profile_url: "https://www.linkedin.com/company/65706971" } }]))).toMatchObject({
      companyLinkedinKey: null, companyLinkedinId: "65706971",
    });
    expect(currentPosition(profile([{ company: { name: "X", public_identifier: "12345" } }]))).toMatchObject({ companyLinkedinKey: null, companyLinkedinId: "12345" });
  });

  it("keeps LinkedIn's order when start dates are unknown, and treats 'Present' as current", () => {
    const p = currentPosition(profile([
      { job_title: "Founder", company: { name: "Acme" }, ended_on: "Present" },
      { job_title: "Advisor", company: { name: "Beta" } },
    ]));
    expect(p).toMatchObject({ title: "Founder", companyName: "Acme" });
  });

  it("returns past companies only when nothing is current, and null when there is nothing", () => {
    expect(currentPosition(profile([{ job_title: "AE", company: { name: "Google" }, ended_on: "2020-01" }]))).toEqual({
      title: null, companyName: null, companyLinkedinKey: null, companyLinkedinId: null, companyLinkedinUrl: null, pastCompanies: ["Google"],
    });
    expect(currentPosition(profile([]))).toBeNull();
    expect(currentPosition(profile(undefined))).toBeNull();
    expect(currentPosition(profile([{ job_title: "Freelancer", ended_on: null }, null, "x"]))).toBeNull();
    expect(currentPosition(null)).toBeNull();
  });

  it("extracts company keys like the SQL function", () => {
    expect(linkedinCompanyKey("https://www.linkedin.com/company/Acme-Inc/?trk=x")).toBe("acme-inc");
    expect(linkedinCompanyKey("https://www.linkedin.com/school/ucla")).toBe("ucla");
    expect(linkedinCompanyKey("https://acme.com")).toBeNull();
    expect(linkedinCompanyKey(null)).toBeNull();
  });
});

describe("saveProfilePosition", () => {
  it("upserts the current position once per workspace member, and skips profiles without one", async () => {
    const { createFakeDb } = await import("../stubs/fake-supabase");
    const { saveProfilePosition } = await import("@/lib/companies/profile-positions");
    const db = createFakeDb();
    const read = (company: string) => ({
      id: "ACoJane",
      specifics: { experience: [{ job_title: "VP Sales", company: { name: company, public_identifier: company.toLowerCase() } }] },
    });
    expect(await saveProfilePosition(db.client, "ws1", read("Stripe"))).toBe(true);
    expect(await saveProfilePosition(db.client, "ws1", read("Plaid"))).toBe(true);
    expect(db.tables.profile_positions).toHaveLength(1);
    expect(db.tables.profile_positions[0]).toMatchObject({ workspace_id: "ws1", provider_id: "ACoJane", title: "VP Sales", company_name: "Plaid", company_linkedin_key: "plaid" });
    expect(await saveProfilePosition(db.client, "ws1", { id: "ACoBob", specifics: {} })).toBe(false);
    expect(db.tables.profile_positions).toHaveLength(1);
  });
});
