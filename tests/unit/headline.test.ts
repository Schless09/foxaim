import { describe, expect, it } from "vitest";
import { parseHeadline } from "@/lib/companies/headline";

const p = (h: string) => parseHeadline(h);

describe("parseHeadline", () => {
  it("reads 'title at company'", () => {
    expect(p("VP Sales at Stripe")).toEqual({ title: "VP Sales", company: "Stripe", pastCompanies: [], via: "at" });
    expect(p("Head of Growth at Acme Corp, building the future of payments")).toMatchObject({ title: "Head of Growth", company: "Acme Corp" });
    expect(p("Co-Founder at LLM-Stats.com (YC S25)")).toMatchObject({ company: "LLM-Stats.com" });
    expect(p("Corporate Controller at Recology Inc.")).toMatchObject({ company: "Recology Inc" });
  });

  it("reads '@' with or without a space", () => {
    expect(p("Founding MLE @ Dashly")).toMatchObject({ title: "Founding MLE", company: "Dashly", via: "at" });
    expect(p("Engineer @stripe")).toMatchObject({ title: "Engineer", company: "Stripe" });
  });

  it("takes the first company when there are several roles", () => {
    expect(p("CEO at Acme & Advisor at Other Co")).toMatchObject({ title: "CEO", company: "Acme" });
    expect(p("Partner at Sequoia | Board member at Stripe")).toMatchObject({ title: "Partner", company: "Sequoia" });
    expect(p("Director at Johnson & Johnson")).toMatchObject({ company: "Johnson & Johnson" });
  });

  it("reads 'founder of company' but not 'head of sales'", () => {
    expect(p("Founder of Acme")).toMatchObject({ title: "Founder", company: "Acme", via: "of" });
    expect(p("Head of Sales")).toMatchObject({ title: "Head of Sales", company: null });
  });

  it("skips education and asides", () => {
    expect(p("MS CS @ Georgia Tech | SDE @ Longtail")).toMatchObject({ title: "SDE", company: "Longtail" });
    expect(p("Student at Stanford University")).toMatchObject({ title: null, company: null });
    expect(p("Talent Partner (ex. Headspace, American Express)")).toMatchObject({ company: null });
    expect(p("✦ Senior Software Engineer ✦ ML @ Relay ✦ DeFi")).toMatchObject({ title: "ML", company: "Relay" });
    expect(p("Recruiting lead hiring now! Message me today for roles in sales and more Instagram:@Recruiter")).toMatchObject({ company: null });
  });

  it("does not guess from separators or commas", () => {
    expect(p("VP Sales | Stripe")).toMatchObject({ title: "VP Sales", company: null });
    expect(p("Software Engineer - AI Builder")).toMatchObject({ company: null });
    expect(p("Software Engineer | Python | AWS")).toMatchObject({ title: "Software Engineer", company: null });
    expect(p("VP Sales, West")).toMatchObject({ company: null });
    expect(p("Johnson & Johnson")).toMatchObject({ company: null });
  });

  it("keeps past companies apart from the current one", () => {
    expect(p("ex-Google")).toEqual({ title: null, company: null, pastCompanies: ["Google"], via: null });
    expect(p("Engineer at Stripe, ex-Google, ex-Meta")).toMatchObject({ company: "Stripe", pastCompanies: ["Google", "Meta"] });
    expect(p("Founder @ Acme | Prev: Meta, Uber")).toMatchObject({ company: "Acme", pastCompanies: ["Meta", "Uber"] });
    expect(p("Former VP at Uber | Advisor")).toMatchObject({ company: null, pastCompanies: ["Uber"] });
    expect(p("Ex-Google | Building something new")).toMatchObject({ company: null, pastCompanies: ["Google"] });
  });

  it("rejects lowercase phrases that only look like 'at company'", () => {
    expect(p("Helping teams at scale")).toMatchObject({ company: null });
    expect(p("Sales leader at the intersection of AI and GTM")).toMatchObject({ company: null });
  });

  it("returns nothing for empty or placeholder headlines", () => {
    expect(p("")).toEqual({ title: null, company: null, pastCompanies: [], via: null });
    expect(p("--")).toMatchObject({ company: null, title: null });
    expect(parseHeadline(null)).toMatchObject({ company: null });
  });

  it("keeps a bare title", () => {
    expect(p("Senior Product Manager")).toMatchObject({ title: "Senior Product Manager", company: null });
    expect(p("Open to work")).toMatchObject({ title: null, company: null });
  });
});
