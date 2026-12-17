import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { mpcH1bCategoryFor, mpcSponsorFit } from "@/lib/mpc/sponsorship";

const h1b = (recent: number, last_year: number | null, categories: Array<{ title: string; count: number }> = []) => ({
  recent,
  last_year,
  categories,
});

describe("mpcSponsorFit", () => {
  it("lets the posting decide when it says either way", () => {
    assert.deepEqual(mpcSponsorFit({ pay: null, flags: ["no_sponsorship"], h1b: h1b(300, 2026) }), {
      kind: "refuses",
      flag: "no_sponsorship",
    });
    assert.deepEqual(mpcSponsorFit({ pay: null, flags: [], perks: ["sponsors"], h1b: h1b(0, null) }), { kind: "offered" });
  });

  it("falls back to the company's H-1B filings when the posting is silent", () => {
    assert.deepEqual(mpcSponsorFit({ pay: null, flags: [], h1b: h1b(40, 2026) }), { kind: "filer", recent: 40, category: null });
    assert.deepEqual(mpcSponsorFit({ pay: null, flags: [], h1b: h1b(0, 2019) }), { kind: "lapsed", last_year: 2019 });
    assert.deepEqual(mpcSponsorFit({ pay: null, flags: [], h1b: h1b(0, null) }), { kind: "none_on_record" });
  });

  it("is unknown with no posting statement and no company record", () => {
    assert.deepEqual(mpcSponsorFit({ pay: null, flags: [] }), { kind: "unknown" });
    assert.deepEqual(mpcSponsorFit(undefined), { kind: "unknown" });
  });

  it("names the candidate's role category when the company files in it", () => {
    const categories = [
      { title: "Customer Service and Support", count: 146 },
      { title: "Engineering and Development", count: 24 },
    ];
    assert.deepEqual(mpcSponsorFit({ pay: null, flags: [], h1b: h1b(30, 2026, categories) }, ["software_backend"]), {
      kind: "filer",
      recent: 30,
      category: "Engineering and Development",
    });
  });
});

describe("mpcH1bCategoryFor", () => {
  const categories = [
    { title: "Engineering and Development", count: 1153 },
    { title: "Product Management", count: 88 },
    { title: "Sales", count: 12 },
  ];

  it("maps role families onto Jobo's H-1B categories", () => {
    assert.equal(mpcH1bCategoryFor(["software_backend"], categories), "Engineering and Development");
    assert.equal(mpcH1bCategoryFor(["data_engineering"], categories), "Engineering and Development");
    assert.equal(mpcH1bCategoryFor(["product_management"], categories), "Product Management");
    assert.equal(mpcH1bCategoryFor(["sales_ae"], categories), "Sales");
  });

  it("is null when the company files nothing in their category", () => {
    assert.equal(mpcH1bCategoryFor(["nursing"], categories), null);
    assert.equal(mpcH1bCategoryFor([], categories), null);
  });
});
