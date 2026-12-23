import { describe, expect, it } from "vitest";
import { renderReply } from "@/lib/inbox/render-reply";

const T = "Hey {{first_name}}, good to hear from you!\n\nSee the jd here: {{job_link}}\n\nPlease grab time here:\n\ncal.com/x";

describe("renderReply", () => {
  it("fills everything when it's all there", () => {
    const r = renderReply(T, { first_name: "Henry", custom: { job_link: "https://jobs.example/1" } }, "s");
    expect(r.text).toContain("Hey Henry, good");
    expect(r.text).toContain("See the jd here: https://jobs.example/1");
    expect(r.missingJobLink).toBe(false);
  });
  it("keeps the name when the job link is missing, and drops the link's line", () => {
    const r = renderReply(T, { first_name: "Henry", custom: { job_link: "" } }, "s");
    expect(r).toEqual({ text: "Hey Henry, good to hear from you!\n\nPlease grab time here:\n\ncal.com/x", missingJobLink: true });
  });
  it("drops the label above a link on its own line", () => {
    expect(renderReply("Hi {{first_name}}\n\nThe JD:\n\n{{job_link}}\n\nBye", { first_name: "Henry" }, "s").text).toBe("Hi Henry\n\nBye");
  });
  it("greets with 'there' without a name, and blanks only what's missing", () => {
    expect(renderReply("Hey {{first_name}} ({{company}}{{job_title}})", { job_title: "CTO" }, "s").text).toBe("Hey there (CTO)");
  });
  it("still fills the name when the spintax is malformed", () => {
    expect(renderReply("{SPIN}Hey {{first_name}}", { first_name: "Henry" }, "s").text).toContain("Henry");
  });
  it("resolves spintax even when a variable is missing", () => {
    expect(renderReply("{SPIN}Hey|Hey{ENDSPIN} {{first_name}} {{company}}", { first_name: "Henry" }, "s").text).toBe("Hey Henry");
  });
});
