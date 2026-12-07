import { describe, expect, it } from "vitest";
import { isEngineMessage } from "@/lib/campaigns/handoff-match";

const sent = [
  { rendered_message: "Hi Ana, great to connect!", rendered_subject: null },
  { rendered_message: "Quick question about your hiring plans.", rendered_subject: "Hiring at Acme" },
];

describe("hand-off detection", () => {
  it("recognizes campaign messages and connection notes the engine sent", () => {
    expect(isEngineMessage("Hi Ana, great to connect!", sent)).toBe(true);
  });

  it("ignores whitespace differences LinkedIn may introduce", () => {
    expect(isEngineMessage("  Hi Ana,\ngreat to   connect! ", sent)).toBe(true);
  });

  it("recognizes InMails sent as subject plus body", () => {
    expect(isEngineMessage("Hiring at Acme\n\nQuick question about your hiring plans.", sent)).toBe(true);
  });

  it("treats anything else as a person writing (a hand-off)", () => {
    expect(isEngineMessage("Thanks Ana, are you free for a call on Thursday?", sent)).toBe(false);
    expect(isEngineMessage("Hi Ana", sent)).toBe(false);
    expect(isEngineMessage("Hi Ana, great to connect!", [])).toBe(false);
  });

  it("treats an empty message (attachment or voice note) as a person writing", () => {
    expect(isEngineMessage("", sent)).toBe(false);
  });
});
