/**
 * Server actions that are deliberately NOT exposed through the public API /
 * MCP, keyed by export name, with the reason.
 *
 * Every server action must be either covered by an operation in
 * ./operations.ts (`covers`) or listed here. tests/unit/api-coverage.test.ts
 * enforces this, so adding a feature forces an explicit decision.
 *
 * `later: true` marks good candidates to expose next (usually blocked on a new
 * scope such as campaigns:write); the rest are internal by design.
 */
export type InternalReason = { reason: string; later?: true };

const auth = "Sign-in and session flow for people in the browser, not an API operation.";
const team = "Membership, roles and invitations: admin UI only.";
const credentials = "Creating or revoking credentials must stay a human action in the app.";
const linkedinAccount = "Connecting LinkedIn accounts needs Unipile's hosted auth in a browser.";
const needsCampaignsWrite = "Changes what a campaign sends; needs a campaigns:write scope first.";

export const INTERNAL_ONLY: Record<string, InternalReason> = {
  // Authentication and onboarding
  signIn: { reason: auth },
  signUp: { reason: auth },
  sendMagicLink: { reason: auth },
  requestPasswordReset: { reason: auth },
  updatePassword: { reason: auth },
  decideAuthorization: { reason: "The OAuth consent decision itself; must be made by the signed-in user." },
  createCompany: { reason: "Onboarding a new company happens in the app." },
  createWorkspace: { reason: "Workspace setup happens in the app; API keys are scoped to one workspace." },
  switchWorkspace: { reason: "Browser session preference (active workspace cookie)." },
  renameWorkspace: { reason: "Workspace administration: admin UI only." },
  setWorkspaceLogo: { reason: "Workspace branding: admin UI only." },
  removeWorkspaceLogo: { reason: "Workspace branding: admin UI only." },
  markNotificationsRead: { reason: "In-app notification UI state." },
  updateProfile: { reason: "A person's own profile; edited in the app." },

  // Team
  inviteMember: { reason: team },
  revokeInvitation: { reason: team },
  updateMemberRole: { reason: team },
  removeMember: { reason: team },
  acceptInvitation: { reason: team },

  // Credentials and safety controls
  createApiKey: { reason: credentials },
  revokeApiKey: { reason: credentials },
  revokeConnectedApp: { reason: credentials },
  setEmergencyStop: { reason: "Safety control that blocks all sending: humans only, in the app." },
  updateWorkspaceSettings: { reason: "Test mode and workspace safety settings: admin UI only." },

  // LinkedIn accounts
  connectAccount: { reason: linkedinAccount },
  reconnectAccount: { reason: linkedinAccount },
  createAccountReconnectLink: { reason: "A reconnect link lets someone sign a LinkedIn account back in to the workspace: a credential, so humans create them in the app." },
  createAccountConnectLink: { reason: "Share links let someone attach a LinkedIn account to the workspace: a credential, so humans create them in the app." },
  revokeAccountConnectLink: { reason: credentials },
  startConnectFromLink: { reason: "Public page for the person holding a share link; starts Unipile hosted auth in their browser." },
  disconnectAccount: { reason: "Removes a LinkedIn account and stops its campaigns: humans only." },
  setAccountPaused: { reason: "Account-level sending control; needs an accounts:write scope first.", later: true },
  updateAccountSettings: { reason: "Daily limits and sending safety settings: humans only." },
  refreshAccountPendingInvites: { reason: "On-demand LinkedIn read for the Accounts page; the hourly sync refreshes the count for everyone else." },
  setAccountContactScope: { reason: "Privacy control over what a teammate's LinkedIn account records: humans only." },
  setPrimarySender: { reason: "Workspace sender routing: which LinkedIn account messages warm leads. Account management stays in the app." },

  // Campaigns
  createCampaign: { reason: needsCampaignsWrite, later: true },
  saveCampaignDetails: { reason: needsCampaignsWrite, later: true },
  loadReviewSample: { reason: "Prospect sample for the campaign builder's review screen; API clients read prospects through the prospect operations." },
  saveSteps: { reason: "Editing message sequences changes what is sent; needs campaigns:write and a preview flow.", later: true },
  setCampaignSenders: { reason: needsCampaignsWrite },
  removeSender: { reason: needsCampaignsWrite },
  setSenderPaused: { reason: needsCampaignsWrite },
  assignProspects: { reason: "Manual sender assignment: app UI only." },
  removeCampaignProspects: { reason: "Removing people from a campaign; needs campaigns:write.", later: true },
  moveCampaignProspects: { reason: "Queues leads to move to other campaigns, which can start LinkedIn outreach once approved; needs campaigns:write and a human's OK to expose.", later: true },
  launchCampaign: { reason: "Starts real LinkedIn outreach: a human must launch campaigns in the app." },
  pauseCampaign: { reason: "Safe to expose (stopping is never harmful); needs campaigns:write.", later: true },
  archiveCampaign: { reason: needsCampaignsWrite },
  splitFirstDegree: {
    reason: "Creates a campaign and moves prospects out of an existing one; needs campaigns:write. New leads can already be split via add_prospects_to_campaign (first_degree=split).",
    later: true,
  },

  setCampaignOwners: { reason: "Chooses which accounts own relationships for a campaign; needs campaigns:write.", later: true },
  askOwnerToConnect: { reason: "Sends a LinkedIn connection request from a relationship owner: a human triggers it from the Unibox." },
  getOwnerRequestStatus: { reason: "Unibox UI state for the ask-an-owner button." },
  connectAtlas: { reason: credentials },
  updateAtlasSettings: { reason: "Atlas integration settings: admin UI only." },
  disconnectAtlas: { reason: credentials },
  retryAtlasFailures: { reason: "Operational retry for the Atlas sync queue: Settings UI only." },
  getAtlasStatus: { reason: "Unibox UI state for the Atlas sync row." },
  sendToAtlas: { reason: "Writes to the workspace's Atlas account; a person triggers it from the Unibox.", later: true },

  // Prospects
  deleteProspects: { reason: "Destructive; keep in the app until there is a reviewed delete flow." },
  addNote: { reason: "Internal notes; candidate for a notes:write operation.", later: true },

  // Network
  openNetworkConversation: { reason: "Opens or creates an empty Unibox conversation for a person in the network; inbox UI only, and sending stays a human action." },
  saveConnectionsAsProspects: { reason: "API clients do this with find_connections followed by add_prospects_to_campaign (or tag_prospects)." },

  // Inbox
  sendReply: { reason: "Sends a LinkedIn message or an email as the user: never from an assistant without a review flow." },
  getComposerOptions: { reason: "Composer UI data: quick replies and the campaign's reply settings." },
  composeReply: { reason: "Fills the reply draft that a person then sends; part of the reply flow, which stays human." },
  draftConversationWithAi: { reason: "Fills the reply draft that a person then sends; part of the reply flow, which stays human." },
  refreshEmailThread: { reason: "Inbox UI: re-fetches an email thread from Instantly." },
  updateInstantlyCampaign: { reason: "Changes what replies and AI drafts say; needs a campaigns:write scope first.", later: true },
  updateCampaignReplySettings: { reason: needsCampaignsWrite, later: true },
  getDoverStatus: { reason: "Inbox UI: whether a person was added to Dover." },
  addToDover: { reason: "Sends a person to the customer's ATS; human action in the inbox for now.", later: true },
  markRead: { reason: "Inbox UI state: whether someone has read a conversation." },
  loadEarlierMessages: { reason: "Inbox UI: pulls a conversation's earlier LinkedIn messages once, when someone opens it." },
  setConversationStatus: { reason: "Inbox triage; candidate for an inbox scope.", later: true },
  setReplyFollowUp: { reason: "Changes when RecruiterBrain follows up on a conversation; inbox triage, candidate for an inbox scope.", later: true },
  listMemory: { reason: "Reads RecruiterBrain's relationship memory for the Unibox panel; candidate for a prospects scope.", later: true },
  addMemoryFact: { reason: "Adds to RecruiterBrain's relationship memory; candidate for a prospects scope.", later: true },
  forgetMemoryFact: { reason: "Removes a fact from RecruiterBrain's relationship memory; candidate for a prospects scope.", later: true },
  dismissNewConnection: { reason: "Inbox UI state: hides a new-connection card." },

  // Templates
  saveTemplate: { reason: "Needs a templates:write scope first.", later: true },
  duplicateTemplate: { reason: "Needs a templates:write scope first." },
  deleteTemplate: { reason: "Destructive; app only." },
  createFolder: { reason: "Template organization UI." },
  deleteFolder: { reason: "Template organization UI." },

  // Email accounts (mailboxes used by campaign email steps)
  connectEmailAccount: { reason: "Connecting a mailbox needs Unipile's hosted auth in a browser." },
  reconnectEmailAccount: { reason: "Connecting a mailbox needs Unipile's hosted auth in a browser." },
  setEmailAccountPaused: { reason: "Pausing or resuming sending is a safety control: app only." },
  updateEmailAccountSettings: { reason: "Daily limits and pacing are safety controls: app only." },
  removeEmailAccount: { reason: "Removes a connected mailbox (credential management): app only." },
  setCampaignEmailAccount: { reason: needsCampaignsWrite, later: true },

  // AI drafts: reviewed by a person in the app by design
  approveDraft: { reason: "Sends an AI-written message: always a person's decision in the app." },
  discardDraft: { reason: "Part of the human review of AI drafts (skips a campaign step)." },
  regenerateDraft: { reason: "Part of the human review of AI drafts." },
  changeDraftPlay: { reason: "Part of the human review of AI drafts: picks what the AI writes for a lead." },
  overrideHeldPlay: { reason: "Overrides the AI's wait or skip for a lead, leading to a message: a person's decision in the app." },
  // Hand-offs to Aimfox: a person approves each one by design
  approveHandoffs: { reason: "Adds leads to another tool's outreach campaign (Aimfox); approval must stay a human action." },
  postHandoffsToSlack: { reason: "Posts waiting hand-offs to the team's Slack channel; a button for people checking Slack setup, not something clients need." },
  dismissHandoffs: { reason: "Part of the human review of hand-offs." },
  loadMoveOptions: { reason: "Feeds the Unibox's move dialog only." },
  moveConversationLead: { reason: "Queues a lead to move to other campaigns from the Unibox, which can start LinkedIn outreach once approved; needs campaigns:write and a human's OK to expose.", later: true },
  redirectHandoffs: { reason: "Approves a hand-off to campaigns other than the step's; approval must stay a human action." },
  approveToRoute: { reason: "Approves a hand-off down the campaign's suggested route (e.g. + Andy intro); approval must stay a human action." },
  handOffConversation: { reason: "Hands a Unibox lead off down their campaign's suggested route right away; approval must stay a human action." },
  draftReplyNow: { reason: "Writes a suggested reply for a person to review in the Unibox; candidate for an inbox scope.", later: true },
  dismissReplyDrafts: { reason: "Inbox UI state: hides a suggested reply." },
  disconnectDoverAction: { reason: "Integration credentials: connecting and disconnecting stays a human action in Settings." },
  updateInboxSettings: { reason: "Slack channel, email CC and ATS keys: admin settings." },
  loadInstantlyMailboxes: { reason: "Platform operator setup: Instantly keys are shared by the deployment." },
  routeInstantlyMailboxes: { reason: "Platform operator setup: Instantly keys are shared by the deployment." },
  removeInstantlyRoute: { reason: "Platform operator setup: Instantly keys are shared by the deployment." },
  updateAiKnowledge: { reason: "Changes what every AI-written message may say; needs a write scope and a review flow first.", later: true },

  // MpcBrain (MPC'able Candidates): Recruitcha-only for now; exposed once the candidate model settles.
  syncMpcInterviews: { reason: "MpcBrain intake: pulls Fathom calls for the recruiter to review.", later: true },
  decideMpcInterview: { reason: "The recruiter's MPC'able yes/no on a call; builds a candidate.", later: true },
  rebuildMpcProfile: { reason: "Rebuilds an MPC candidate's profile with Gemini.", later: true },
  saveMpcResume: { reason: "Stores an MPC candidate's resume text.", later: true },
  setMpcCandidateStatus: { reason: "Marks an MPC candidate off market, placed, withdrawn or archived.", later: true },
  setMpcResumeChannels: { reason: "Workspace setup: which Slack channels MpcBrain reads resumes from." },
  attachMpcInboxResume: { reason: "Files a Slack resume under an MPC candidate and rebuilds the profile.", later: true },
  dismissMpcInboxResume: { reason: "Hides a Slack file that isn't a candidate's resume.", later: true },
  importMpcFromAtlas: { reason: "Pulls an MPC candidate's Atlas resume, calls and notes, then rebuilds the profile.", later: true },
  runMpcMatching: { reason: "Reads Wilbur job boards for one MPC candidate's shared searches now (the daily sweep does the same).", later: true },
};
