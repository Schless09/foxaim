import { describe, expect, it } from "vitest";
import { countVariations, parseSpintax, renderSpintax, sampleVariations, seededRandom, validateSpintax } from "@/lib/spintax";

const pick = (idx: number, n: number) => () => (idx + 0.5) / n;

describe("spintax parser", () => {
  it("renders the Aimfox example with independent blocks", () => {
    const t = "{SPIN}Hi|Hey|Hello{ENDSPIN} {{first_name}},\n{SPIN}I came across your profile|I noticed your work{ENDSPIN}.";
    expect(renderSpintax(t, pick(0, 3))).toBe("Hi {{first_name}},\nI came across your profile.");
    const r = seededRandom(42);
    const out = renderSpintax(t, r);
    expect(out).toMatch(/^(Hi|Hey|Hello) \{\{first_name\}\},\n(I came across your profile|I noticed your work)\.$/);
  });

  it("selects every option across many renders", () => {
    const r = seededRandom(1);
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) seen.add(renderSpintax("{SPIN}a|b|c|d{ENDSPIN}", r));
    expect([...seen].sort()).toEqual(["a", "b", "c", "d"]);
  });

  it("preserves whitespace and punctuation inside options", () => {
    expect(renderSpintax("{SPIN}  Hi there!  |x{ENDSPIN}", pick(0, 2))).toBe("  Hi there!  ");
    expect(renderSpintax("A{SPIN}, b.|;{ENDSPIN}C", pick(1, 2))).toBe("A;C");
  });

  it("supports empty options", () => {
    expect(renderSpintax("Hi{SPIN}| there{ENDSPIN}!", pick(0, 2))).toBe("Hi!");
  });

  it("leaves text without spin untouched", () => {
    expect(renderSpintax("Plain {{first_name}} | text")).toBe("Plain {{first_name}} | text");
  });

  it("reports unclosed blocks and renders them literally", () => {
    const v = validateSpintax("{SPIN}Hi|Hey");
    expect(v.valid).toBe(false);
    expect(v.errors[0].code).toBe("UNCLOSED_SPIN");
    expect(renderSpintax("{SPIN}Hi|Hey")).toBe("{SPIN}Hi|Hey");
  });

  it("reports stray ENDSPIN", () => {
    const v = validateSpintax("Hi{ENDSPIN}");
    expect(v.errors[0].code).toBe("UNEXPECTED_ENDSPIN");
  });

  it("rejects nested blocks", () => {
    const v = validateSpintax("{SPIN}a|{SPIN}b|c{ENDSPIN}{ENDSPIN}");
    expect(v.valid).toBe(false);
    expect(v.errors.map((e) => e.code)).toContain("NESTED_SPIN");
  });

  it("warns on single-option and empty blocks but stays valid", () => {
    const v = validateSpintax("{SPIN}only{ENDSPIN} {SPIN}{ENDSPIN}");
    expect(v.valid).toBe(true);
    expect(v.warnings.map((w) => w.code)).toEqual(["SINGLE_OPTION", "EMPTY_BLOCK"]);
  });

  it("is case sensitive like Aimfox", () => {
    expect(parseSpintax("{spin}a|b{endspin}").nodes).toEqual([{ type: "text", value: "{spin}a|b{endspin}" }]);
  });

  it("counts and samples variations deterministically", () => {
    const t = "{SPIN}a|b{ENDSPIN}{SPIN}1|2|3{ENDSPIN}";
    expect(countVariations(t)).toBe(6);
    const s1 = sampleVariations(t, 6, 7);
    expect(s1).toHaveLength(6);
    expect(sampleVariations(t, 6, 7)).toEqual(s1);
  });
});
