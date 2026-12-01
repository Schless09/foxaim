import { describe, expect, it } from "vitest";
import { extractVariables, missingVariablesFor, renderMessage } from "@/lib/personalization";

const vars = { first_name: "Ana", last_name: "Lee", company: "Acme", job_title: "CTO", linkedin_url: "https://linkedin.com/in/ana", custom: { city: "Lisbon" } };

describe("personalization", () => {
  it("extracts standard and custom variables", () => {
    expect(extractVariables("Hi {{ first_name }} from {{company}} in {{city}}")).toEqual(["first_name", "company", "city"]);
  });

  it("renders spintax and variables together", () => {
    const r = renderMessage("{SPIN}Hi|Hi{ENDSPIN} {{first_name}} at {{company}} ({{city}})", vars, { seed: "x" });
    expect(r).toEqual({ ok: true, text: "Hi Ana at Acme (Lisbon)", usedFallbacks: [] });
  });

  it("never returns text with unresolved variables", () => {
    const r = renderMessage("Hi {{first_name}}, love {{unknown_field}}", vars);
    expect(r).toEqual({ ok: false, reason: "missing_variables", missing: ["unknown_field"] });
  });

  it("treats blank values as missing", () => {
    const r = renderMessage("Hi {{first_name}}", { ...vars, first_name: "   " });
    expect(r.ok).toBe(false);
  });

  it("uses fallbacks only when the policy allows it", () => {
    const p = { ...vars, first_name: null };
    expect(renderMessage("Hi {{first_name}}", p, { fallbacks: { first_name: "there" } }).ok).toBe(false);
    expect(renderMessage("Hi {{first_name}}", p, { policy: "fallback", fallbacks: { first_name: "there" } })).toEqual({
      ok: true, text: "Hi there", usedFallbacks: ["first_name"],
    });
  });

  it("is deterministic for the same seed (retries never regenerate a different message)", () => {
    const t = "{SPIN}a|b|c|d|e{ENDSPIN}{SPIN}1|2|3|4|5{ENDSPIN}";
    const a = renderMessage(t, vars, { seed: "cp1:step1" });
    const b = renderMessage(t, vars, { seed: "cp1:step1" });
    expect(a).toEqual(b);
  });

  it("rejects invalid spintax", () => {
    expect(renderMessage("{SPIN}a|b", vars)).toMatchObject({ ok: false, reason: "invalid_spintax" });
  });

  it("only requires variables in the chosen option", () => {
    const r = renderMessage("{SPIN}Hey {{nickname}}|Hello{ENDSPIN}", vars, { random: () => 0.9 });
    expect(r).toEqual({ ok: true, text: "Hello", usedFallbacks: [] });
  });

  it("lists missing variables for warnings", () => {
    expect(missingVariablesFor("{{first_name}} {{city}} {{team}}", vars)).toEqual(["team"]);
  });
});
