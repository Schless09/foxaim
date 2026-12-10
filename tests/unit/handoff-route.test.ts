import { describe, expect, it } from "vitest";
import { HANDOFF_ROUTE, handoffSlackMessage, routeButtonLabel, routeTargetIds } from "@/lib/handoffs/shared";
import { alertBlocks, INBOX_ACTIONS, type AlertView } from "@/lib/inbox/slack-blocks";

const NIRAT = "ca1407f2-cb03-4cb8-aaa3-5ac2dae62baf";
const ANDY = "3ff596f0-0a1d-48b4-bed1-26c2e809267a";
const OWN = "11111111-1111-4111-8111-111111111111";

describe("routeTargetIds", () => {
  it("lists the hand-off step's campaign, then its relationship owner", () => {
    expect(routeTargetIds([{ action: "handoff", subject: "FOXAIM", body: NIRAT, owner_campaign_id: ANDY }], OWN)).toEqual([NIRAT, ANDY]);
  });
  it("skips Aimfox targets, non hand-off steps, repeats and the campaign itself", () => {
    expect(
      routeTargetIds(
        [
          { action: "message", subject: "FOXAIM", body: NIRAT },
          { action: "handoff", subject: "AIMFOX_API_KEY", body: "abc12345", owner_campaign_id: ANDY },
          { action: "handoff", subject: "foxaim", body: ` ${OWN} `, owner_campaign_id: ANDY },
        ],
        OWN,
      ),
    ).toEqual([ANDY]);
  });
});

describe("routeButtonLabel", () => {
  const route = [{ id: NIRAT, name: "Nirat · Senior Full Stack Engineer" }, { id: ANDY, name: "Andy intro" }];
  it("adds the rest of the route to a queued hand-off", () => expect(routeButtonLabel(route, NIRAT)).toBe("Approve + Andy intro"));
  it("names the whole route otherwise", () => expect(routeButtonLabel(route, null)).toBe("Hand off to Nirat · Senior Full Stack Engineer + Andy intro"));
  it("is null when the route adds nothing", () => {
    expect(routeButtonLabel([route[0]], NIRAT)).toBeNull();
    expect(routeButtonLabel([], NIRAT)).toBeNull();
  });
});

describe("hand-off Slack message", () => {
  const base = { prospectName: "Jane Doe", profileUrl: "https://linkedin.com/in/jane", senderName: "Drew", campaignName: "Procense_Full-stack SWE", waitedMinutes: 30, reviewUrl: "https://x/handoffs", handoffId: "h1" };
  const buttons = (m: { blocks: unknown[] }) => ((m.blocks.find((b) => (b as { type: string }).type === "actions") as { elements: { action_id: string; text: { text: string } }[] }).elements);
  it("offers the route button when given", () => {
    const b = buttons(handoffSlackMessage({ ...base, routeLabel: "Approve + Andy intro" })).find((e) => e.action_id === HANDOFF_ROUTE);
    expect(b?.text.text).toBe("Approve + Andy intro");
  });
  it("has no route button without one", () => {
    expect(buttons(handoffSlackMessage(base)).some((e) => e.action_id === HANDOFF_ROUTE)).toBe(false);
  });
});

describe("reply alert route button", () => {
  const v: AlertView = { conversationId: "c1", channel: "linkedin", leadName: "Aayush", leadDetail: null, sender: "Drew", campaignName: "Procense_Full-stack SWE", intentLabel: null, summary: null, latestReply: "Sure", draft: null, quickReplies: [], aiAvailable: false, state: "open", url: "https://x" };
  const ids = (blocks: unknown[]) => blocks.flatMap((b) => ((b as { elements?: { action_id?: string }[] }).elements ?? []).map((e) => e.action_id));
  it("shows Hand off with the route while open", () => {
    const { blocks } = alertBlocks({ ...v, route: "Nirat + Andy intro" });
    expect(ids(blocks)).toContain(INBOX_ACTIONS.handoff);
    expect(new Set(ids(blocks).filter(Boolean)).size).toBe(ids(blocks).filter(Boolean).length);
  });
  it("hides it without a route or once answered", () => {
    expect(ids(alertBlocks(v).blocks)).not.toContain(INBOX_ACTIONS.handoff);
    expect(ids(alertBlocks({ ...v, route: "Nirat + Andy intro", state: "sent" }).blocks)).not.toContain(INBOX_ACTIONS.handoff);
  });
});
