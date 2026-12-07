import { describe, expect, it } from "vitest";
import { createFakeDb } from "../stubs/fake-supabase";
import { findPriorOutreach, verdictOf } from "@/lib/campaigns/prior-outreach";
import { companyTerms, matchRole, roleSignals } from "@/lib/campaigns/role-match";
import { nameFromSlug, prospectDisplayName } from "@/lib/prospects/display-name";

const WS = "ws-1";
const CAMPAIGN = { id: "c-this", name: "Procense_Full-stack SWE" };
const TEMPLATE = "{SPIN}Hi|Hey{ENDSPIN} {{first_name}}, I'm helping a seed-stage team in New York find a full-stack engineer to own their customer platform end to end. Open to a quick chat?";

const cp = (campaign_id: string, prospect_id: string, over: Record<string, unknown> = {}) => ({
  workspace_id: WS, campaign_id, prospect_id, status: "pending", current_step: 0, assigned_account_id: null, invited_at: null, replied_at: null, ...over,
});
const log = (campaign_id: string | null, prospect_id: string, action: string, message: string | null, created_at = "2026-11-01T10:00:00Z", workspace_id = WS) => ({
  workspace_id, campaign_id, prospect_id, account_id: "acc-andy", action, message, outcome: "success", created_at,
});

const seed = () =>
  createFakeDb({
    campaigns: [
      { id: "c-this", workspace_id: WS, name: "Procense_Full-stack SWE" },
      { id: "c-same-name", workspace_id: WS, name: "Procense_Full-stack SWE · 1st connections" },
      { id: "c-other", workspace_id: WS, name: "Healthleap_Backend" },
    ],
    campaign_prospects: [
      cp("c-this", "p1"),
      cp("c-other", "p1", { status: "replied", current_step: 1, replied_at: "2026-11-20T10:00:00Z" }),
      cp("c-other", "p2", { status: "waiting_connection", current_step: 1, invited_at: "2026-10-01T10:00:00Z" }),
      cp("c-other", "p4"),
      cp("c-same-name", "p5", { current_step: 1 }),
    ],
    sending_logs: [
      // p1: pitched from another campaign, but the message names Procense
      log("c-other", "p1", "message", "Hey Jo, quick one: Procense is hiring a full-stack engineer and you came to mind."),
      // p2: invite without a note
      log("c-other", "p2", "connection_request", null, "2026-10-01T10:00:00Z"),
      // p4: a profile visit isn't outreach; another workspace's send isn't ours
      log("c-other", "p4", "profile_visit", null),
      log("c-x", "p4", "message", "Procense is hiring", "2026-10-01T10:00:00Z", "ws-2"),
      // p5: campaign name says this role, but the message is about something else
      log("c-same-name", "p5", "message", "Hi Sam, congrats on the new job! Hope the move went well."),
      // p6: no company name, but it's this campaign's copy
      log(null, "p6", "manual_message", "Hey Lee, I'm helping a seed-stage team in New York find a full-stack engineer to own their customer platform end to end. Open to a quick chat?"),
    ],
    handoffs: [],
    conversations: [
      // p3: a teammate's own DM thread, not linked to the prospect record. The role came up in an older message.
      { id: "conv-3", workspace_id: WS, account_id: "acc-anjali", prospect_id: null, attendee_provider_id: "ACo3", campaign_id: null, last_message_at: "2026-11-02T10:00:00Z", last_message_preview: "Thanks, I'll think about it", last_message_direction: "inbound", history_loaded_at: null },
      // p4: a new-connection card with no messages
      { id: "conv-4", workspace_id: WS, account_id: "acc-andy", prospect_id: "p4", attendee_provider_id: "ACo4", campaign_id: null, last_message_at: null, last_message_preview: null, last_message_direction: null, history_loaded_at: null },
    ],
    messages: [
      { workspace_id: WS, conversation_id: "conv-3", direction: "outbound", body: "Would you be open to hearing about the engineering team at PROCENSE?", sent_at: "2026-11-01T10:00:00Z" },
      { workspace_id: WS, conversation_id: "conv-3", direction: "inbound", body: "Thanks, I'll think about it", sent_at: "2026-11-02T10:00:00Z" },
    ],
  });

describe("prior outreach", () => {
  it("decides 'this role' from what the messages say, not which campaign sent them", async () => {
    const out = await findPriorOutreach(seed().client, {
      workspaceId: WS,
      campaign: CAMPAIGN,
      stepBodies: [TEMPLATE],
      prospects: [{ id: "p1" }, { id: "p2" }, { id: "p3", providerIds: ["ACo3"] }, { id: "p4" }, { id: "p5" }, { id: "p6" }],
    });
    expect(out.get("p1")).toMatchObject({ verdict: "this_role", replied: true });
    expect(out.get("p1")!.touches[0].match).toMatchObject({ reason: "Mentions “Procense”" });
    expect(out.get("p1")!.touches[0].match!.excerpt).toContain("Procense is hiring");

    expect(out.get("p2")).toMatchObject({ verdict: "contacted" });
    expect(out.get("p2")!.touches[0]).toMatchObject({ label: "Invited", hasText: false, sameRole: false });

    expect(out.get("p3")).toMatchObject({ verdict: "this_role", replied: true });
    expect(out.get("p3")!.touches[0]).toMatchObject({ kind: "conversation", conversationId: "conv-3", historyLoaded: false });
    expect(out.get("p3")!.touches[0].match!.reason).toBe("Mentions “PROCENSE”");

    expect(out.get("p4")).toMatchObject({ verdict: "none", touches: [] });
    expect(out.get("p5")).toMatchObject({ verdict: "contacted" });
    expect(out.get("p6")).toMatchObject({ verdict: "this_role" });
    expect(out.get("p6")!.touches[0].match!.reason).toBe("Same message as this campaign");
  });

  it("treats this campaign's own sends and hand-offs as this role", async () => {
    const db = createFakeDb({
      campaigns: [{ ...CAMPAIGN, workspace_id: WS }],
      campaign_prospects: [],
      sending_logs: [log("c-this", "p9", "connection_request", null)],
      handoffs: [{ workspace_id: WS, campaign_id: "c-this", prospect_id: "p8", account_id: "a", status: "sent", decided_at: "2026-11-02T00:00:00Z", created_at: "2026-11-01T00:00:00Z" }],
      conversations: [],
      messages: [],
    });
    const out = await findPriorOutreach(db.client, { workspaceId: WS, campaign: CAMPAIGN, prospects: [{ id: "p9" }, { id: "p8" }] });
    expect(out.get("p9")).toMatchObject({ verdict: "this_role" });
    expect(out.get("p8")!.touches[0]).toMatchObject({ kind: "handoff", label: "Handed off to Aimfox", sameRole: true });
    expect(verdictOf([])).toBe("none");
  });
});

describe("role matching", () => {
  it("takes the company from the campaign name", () => {
    expect(companyTerms("Procense_Full-stack SWE")).toEqual(["procense"]);
    expect(companyTerms("Procense_Full-stack SWE · 1st connections")).toEqual(["procense"]);
    expect(companyTerms("HealthLeap - Senior Backend Engineer")).toEqual(["healthleap"]);
  });
  it("needs a whole-word mention or reused copy", () => {
    const s = roleSignals("Procense_Full-stack SWE", [TEMPLATE]);
    expect(matchRole("We're at procense.", s)).not.toBeNull();
    expect(matchRole("Check out procenseless things", s)).toBeNull();
    expect(matchRole("Hi Jo, are you hiring a full-stack engineer?", s)).toBeNull();
    expect(matchRole(null, s)).toBeNull();
  });
});

describe("prospect display names", () => {
  it("falls back to the network name, then the profile URL slug", () => {
    expect(prospectDisplayName({ first_name: "Jo", last_name: null })).toBe("Jo");
    expect(prospectDisplayName({ first_name: null, last_name: null, public_identifier: "jane-doe-4b2a91" }, "Jane Q. Doe")).toBe("Jane Q. Doe");
    expect(prospectDisplayName({ first_name: null, last_name: null, public_identifier: "jane-doe-4b2a91" })).toBe("Jane Doe");
    expect(prospectDisplayName({ first_name: " ", last_name: null, public_identifier: null })).toBe("Unknown");
    expect(nameFromSlug("jos%C3%A9-ruiz")).toBe("José Ruiz");
  });
});
