import { describe, expect, it } from "vitest";
import { cleanProfileName, nameFilledFromProfile, needsProfileNames } from "@/lib/engine/profile-names";

const none = { first_name: null, last_name: null };

describe("needsProfileNames", () => {
  it("is true when a LinkedIn step uses a name the prospect lacks", () => {
    expect(needsProfileNames({ action: "connection_request", body: "Hey {{first_name}}" }, none)).toBe(true);
    expect(needsProfileNames({ action: "message", body: "Hi {{ last_name }}" }, { first_name: "Jo", last_name: " " })).toBe(true);
  });
  it("is false when names are present, unused, or the step isn't LinkedIn", () => {
    expect(needsProfileNames({ action: "connection_request", body: "Hey {{first_name}}" }, { first_name: "Jo", last_name: null })).toBe(false);
    expect(needsProfileNames({ action: "connection_request", body: "Hey there" }, none)).toBe(false);
    expect(needsProfileNames({ action: "email", body: "Hey {{first_name}}" }, none)).toBe(false);
    expect(needsProfileNames({ action: "profile_visit", body: "" }, none)).toBe(false);
  });
});

describe("cleanProfileName", () => {
  it("keeps ordinary names", () => {
    expect(cleanProfileName("Jane")).toBe("Jane");
    expect(cleanProfileName("Mary-Kate")).toBe("Mary-Kate");
    expect(cleanProfileName("José")).toBe("José");
    expect(cleanProfileName("O'Neil")).toBe("O'Neil");
  });
  it("drops emoji, credentials and bracketed extras", () => {
    expect(cleanProfileName("✨ Sam")).toBe("Sam");
    expect(cleanProfileName("Jane, PhD")).toBe("Jane");
    expect(cleanProfileName("Alex (he/him)")).toBe("Alex");
    expect(cleanProfileName("Chris | Hiring")).toBe("Chris");
  });
  it("returns null for nothing usable", () => {
    expect(cleanProfileName(null)).toBeNull();
    expect(cleanProfileName("🚀🚀")).toBeNull();
    expect(cleanProfileName("  ")).toBeNull();
  });
});

describe("nameFilledFromProfile", () => {
  const cr = { action: "connection_request" as const, body: "Hey {{first_name}}" };
  const email = { action: "email" as const, body: "Hi", subject: "For {{first_name}}" };
  it("is true when only LinkedIn steps use the name", () => {
    expect(nameFilledFromProfile("first_name", [cr, { action: "message", body: "Thanks" }])).toBe(true);
  });
  it("is false when an email step uses the name, or the variable isn't a name", () => {
    expect(nameFilledFromProfile("first_name", [cr, email])).toBe(false);
    expect(nameFilledFromProfile("company", [{ action: "connection_request", body: "At {{company}}" }])).toBe(false);
  });
  it("ignores AI-written steps", () => {
    expect(nameFilledFromProfile("first_name", [cr, { ...email, ai_mode: "review" }])).toBe(true);
  });
});
