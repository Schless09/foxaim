import { describe, expect, it } from "vitest";
import { isLikelyStaffingCompanyName, isStaffingIndustry } from "@/lib/mpc/agency";

describe("agency filter", () => {
  it("knows staffing industry tags in both spellings", () => {
    expect(isStaffingIndustry("Staffing and Recruiting")).toBe(true);
    expect(isStaffingIndustry("HR & Staffing")).toBe(true);
    expect(isStaffingIndustry("Outsourcing and Offshoring Services")).toBe(true);
    expect(isStaffingIndustry("Software Development")).toBe(false);
  });
  it("knows staffing firms by name, not product companies", () => {
    expect(isLikelyStaffingCompanyName("Acme Staffing")).toBe(true);
    expect(isLikelyStaffingCompanyName("Rise & Co. Talent")).toBe(true);
    expect(isLikelyStaffingCompanyName("Robert Half")).toBe(true);
    expect(isLikelyStaffingCompanyName("Stripe")).toBe(false);
    expect(isLikelyStaffingCompanyName("Greenhouse Software")).toBe(false);
  });
});
