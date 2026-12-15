import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { normalizeMpcCandidateProfile } from "@/lib/mpc/candidateProfile";
import { mpcCandidateRoleFamilies } from "@/lib/mpc/candidateRoleFamilies";

const known = (value: unknown, source = "transcript") => ({ value, state: "known", evidence: "quote", source });

describe("mpcCandidateRoleFamilies", () => {
  it("categorises by the roles they're targeting, primary first", () => {
    const profile = normalizeMpcCandidateProfile({
      current_title: "Senior Software Engineer",
      wants: { roles: known(["Backend Engineer", "Founding Engineer", "Senior Software Engineer"]) },
    });
    assert.deepEqual(mpcCandidateRoleFamilies(profile), ["software_backend", "software_general"]);
  });

  it("reads recruiter shorthand like TPM and AE", () => {
    const profile = normalizeMpcCandidateProfile({ wants: { roles: known(["Senior TPM", "Enterprise AE"]) } });
    assert.deepEqual(mpcCandidateRoleFamilies(profile), ["technical_program_mgmt", "sales_ae"]);
  });

  it("falls back to their current title when no target roles are stated", () => {
    const profile = normalizeMpcCandidateProfile({ current_title: "Technical Program Manager" });
    assert.deepEqual(mpcCandidateRoleFamilies(profile), ["technical_program_mgmt"]);
    assert.deepEqual(mpcCandidateRoleFamilies(null, "Account Executive"), ["sales_ae"]);
  });
});
