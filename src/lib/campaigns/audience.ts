/** Who a campaign reaches out to (shared by the UI, server actions and the API). */
export const CAMPAIGN_AUDIENCES = ["recruiting", "business_development"] as const;
export type CampaignAudience = (typeof CAMPAIGN_AUDIENCES)[number];

export const AUDIENCE_LABEL: Record<CampaignAudience, string> = {
  recruiting: "Recruiting",
  business_development: "Business development",
};

export const AUDIENCE_HINT: Record<CampaignAudience, string> = {
  recruiting: "Candidates for roles you're filling.",
  business_development: "Hiring managers and other potential clients.",
};

export const AUDIENCE_REQUIRED = "Choose whether this campaign is for recruiting or business development";
