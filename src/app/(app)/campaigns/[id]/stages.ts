// The stat cards at the top of a campaign double as filters for its prospects.
// Each stage matches the same rows its card counts.
export const PROSPECT_STAGES = ["all", "invited", "connected", "replied", "handed_off", "awaiting"] as const;
export type ProspectStage = (typeof PROSPECT_STAGES)[number];

export const STAGE_LABEL: Record<ProspectStage, string> = {
  all: "All prospects",
  invited: "Invited",
  connected: "Connected",
  replied: "Replied",
  handed_off: "Handed off",
  awaiting: "Awaiting acceptance",
};

type StageRow = { status: string; connection: string; replied: boolean };

export function inStage(r: StageRow, stage: ProspectStage): boolean {
  switch (stage) {
    case "all": return true;
    case "invited": return r.connection === "pending" || r.connection === "connected";
    case "connected": return r.connection === "connected";
    case "replied": return r.replied;
    case "handed_off": return r.status === "handed_off";
    case "awaiting": return r.status === "waiting_connection";
  }
}
