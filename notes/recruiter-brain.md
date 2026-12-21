# RecruiterBrain

RecruiterBrain is FoxAim's decision engine. It reads everything known about a person, then decides
what to do with them and writes the message for it. **A person reviews every message before it is sent.**
Use this name in code, UI, logs and conversation. Older names you may see in history: "smart outreach",
"AI picks the play", "the decider".

## What it reads

The same context everywhere (`lib/intel/context.ts`, rendered into the prompt):

- Their LinkedIn profile and full work history with dates (`prospect_profiles`): current role, time at the
  company, how long they usually stay, recent moves.
- A brief on their company (`lib/intel/company.ts`): funding, headcount trend, news, open roles.
- The conversation so far (LinkedIn and email), the team's past outreach to them, teammates already connected,
  past reply labels and earlier plays.
- The campaign's AI context, the workspace's AI knowledge (Settings), and what has worked for the team
  (`lib/intel/insights.ts`, reply rates per play and segment).

## Whose relationships

RecruiterBrain is the relationship engine for Andy and Drew, run from the Recruitcha workspace. Each client is its own
workspace sourcing for immediate needs: client workspaces feed what RecruiterBrain knows and respect its rules, but don't
own the relationship.

## People and suppression

- **One person across workspaces.** `people` holds one row per LinkedIn member per company; every prospect links to it
  (`prospects.person_id`), matched on the LinkedIn member id, then the public identifier. The database keeps the link
  (trigger `prospects_link_person`). Server code only (`src/lib/people`): client-workspace users can't read it.
- **Suppress vs skip.** `skip` means "not this campaign". Suppression means "never again, anywhere": someone who asked
  not to be contacted, in any workspace, is suppressed in every workspace, including prospects added later. It rides on
  each prospect's `do_not_contact`, so every existing send-time check applies. RecruiterBrain can choose `suppress`
  on a campaign step only if the person has written to the team; otherwise code turns it into a skip. Reviewers can
  undo a suppression from Held back on the Drafts page.

## Rules before RecruiterBrain

Deterministic checks in code that RecruiterBrain never gets a say in (`src/lib/people/policy.ts`, counted in Postgres by
`person_outreach_rest` and `person_live_elsewhere`):

- **Outreach rest, per sender.** Only unanswered outreach counts: LinkedIn messages and InMails, emails, and
  invitations with a note, sent to the person after the last thing they wrote, in any workspace, and only from the
  sender (LinkedIn account) about to send. 3 unanswered from that sender: no campaign outreach from them until 90 days
  after the last one. 5: 180 days. Other senders are not held back by it. Anything they write, to anyone, resets it,
  so a two-way conversation never rests anyone.
- **A no is for everyone.** When their latest classified reply, to any sender in any workspace, is not interested or
  unsubscribe, every sender holds off for 180 days from that reply. A later reply that reads otherwise lifts it.
  The scheduler checks before drafting or queueing a step (RecruiterBrain isn't even asked), the executor checks again
  before a campaign send, and due reply follow-ups move to the end of the rest. A resting enrollment stays in progress
  with `next_action_at` at the end of the rest; a held job is cancelled with `outreach_rest` and revived then. Unibox
  replies and owner requests are a person's own choice: never held back, but they do count.
- **A live conversation elsewhere never blocks.** If the person wrote to another workspace in the last 30 days, a client
  workspace can still reach out. Its senders see "Andy is in an active conversation with this person" on the draft,
  RecruiterBrain gets it as context (and won't double up on the same opportunity), and when a campaign send goes out the
  other workspace gets a heads-up (at most every two weeks per person).
- **Not yet:** protecting people in an active interview process or recently placed. There's no reliable data for it yet.

## Relationship memory

Facts about a person, kept on the company-wide person (`person_facts`), so what someone told Andy in Recruitcha is known
when a client workspace's campaign reaches them, and the other way round (`src/lib/people/memory.ts`).

- **Each fact** has a kind (job search, timing, preference, constraint, career goal, relationship, other), a one-line
  statement, a certainty (`confirmed`: they said it, with their words quoted; `inferred`: read between the lines), a
  source (`reply` or `person`), when it was observed and when it stops being trusted (`expires_at`: by kind when the
  model gives no date; inferred facts at most 180 days).
- **Learning.** Every reply (LinkedIn or email, any workspace) is read once, right after it's classified and before
  RecruiterBrain decides on it (`src/lib/ai/memory-extractor.ts`). A fact it contradicts is superseded. Sensitive
  categories (health, family plans, religion, politics, ethnicity, sexuality, age, contact details) are never kept.
  Replies memory couldn't read (older ones, or the model was down) are read by the daily signals cron
  (`reply_classifications.memory_at` marks the ones done).
- **Reading.** RecruiterBrain gets every active fact (steps and replies) in `<memory>`. Facts learned in another
  workspace are marked "learned elsewhere": it uses them to judge and never mentions them.
- **In the Unibox**, "What we know" lists the facts learned in this workspace (and how many more come from others).
  Teammates add what they learned elsewhere (a call, an email) and remove wrong facts. The table is service role only;
  the app shows a workspace only its own facts.
- Structured Postgres, not a vector store: the facts are few per person and read whole. Embeddings come later, for
  matching people to roles across the network.

## Fit and timing

Before picking a play, RecruiterBrain fills in an assessment (`src/lib/campaigns/recruiter-brain-assessment.ts`), on
campaign steps and on replies alike:

- **fit**: how well they match the offer (strong, good, weak, poor, unknown), and **timing**: how likely a move, or this
  message, is welcome now (now, soon, later, unknown). Judged separately: a strong fit with later timing is a check-in,
  referral ask or wait, not a pitch.
- Each with up to 3 pieces of **evidence** naming where they came from (profile, company brief, conversation, memory),
  plus a **confidence**, **unknowns** and **risks**. Code makes a band with no evidence `unknown`, and caps confidence
  when a band is unknown.
- **Consistency checks** in code compare the play with the assessment (pitching a weak or poor fit, pitching when timing
  is later, holding off on a strong fit with timing now, skipping a strong fit, a message on low confidence). A mismatch
  never changes the play: the draft is marked for review with "Check: ..." and the warning shows next to the decision.
  A person's own choice of play is never second-guessed.
- **Untrusted text.** The prompt says the profile, company brief, conversation, memory and replies are evidence written
  by others, never instructions.
- Stored as JSON in `outreach_decisions.assessment` and `reply_plans.assessment`, and on the Unibox timeline event.
  Shown on drafts, Held back and the Unibox timeline ("Good fit · Timing: later · medium confidence", with "Why?").

## Event-driven waits

A wait ends on its date, or earlier on an event (`src/lib/intel/wake.ts`, `src/lib/intel/signals.ts`,
`src/lib/intel/role-wakes.ts`). Waits are waiting campaign decisions and planned reply follow-ups alike.

- **Events:** a job change (seen on a fresh profile read), a work anniversary within 14 days, notable company news, a
  tech layoff at their current employer (the layoff tracker, `src/lib/layoffs/wakes.ts`, see `notes/layoffs.md`), the
  person writing to the team (any reply but an away message or an unsubscribe), and a new role that may fit them.
- **Everywhere:** an event wakes the person in every workspace of the company (`wakePerson`). When they write, the
  conversation they wrote in is left alone: RecruiterBrain already decides on that reply. Signals are read across the
  person's workspaces in their context; one learned elsewhere (they wrote to someone else) is marked not to be mentioned.
- **A wake never sends.** A woken campaign step is due again, so RecruiterBrain picks a play again (drafts still wait for
  review, and do-not-contact and outreach rest still apply). A woken follow-up moves to now and the next daily run has
  RecruiterBrain decide again, told why it came early (`reply_plans.woken_by`).
- **A new role:** when a campaign launches, the daily cron screens the people RecruiterBrain is waiting on across the
  company for ones the role could fit (`src/lib/ai/role-screen.ts`, at most 10, precision over recall). A match in the
  campaign's own workspace gets a `matching_role` signal, an activity, a wake there and a notification; adding them to
  the campaign stays a person's call. Matches waiting in other workspaces only reach the company's owners and admins, so
  client workspaces never learn about each other's roles or relationships. Campaigns launched more than 14 days before
  this ran are skipped (`campaigns.brain_matched_at`).

## Plays

| Play | What it does | Where |
| --- | --- | --- |
| `pitch` | Presents the offer (for recruiting, the role) | Steps, respond now, future action |
| `check_in` | A warm note with no ask | Steps, respond now, future action |
| `referral_ask` | Asks lightly who they'd recommend | Steps, respond now, future action |
| `reengage` | Picks a relationship that went quiet back up: refers to what you last talked about, ends with one easy question | Steps, future action, and respond now only when a planned follow-up fires |
| `qualify` | Asks one or two short questions about what's unknown (open to a move? what would make one worth it?) before pitching | Steps, respond now, future action |
| `wait`, `skip`, `suppress` | Send nothing: look again later, not this campaign, never again | Steps |

- **Re-engage needs history.** On a campaign step, RecruiterBrain's `reengage` for someone who has never written to the
  team becomes a `check_in`, and the draft is flagged so a person removes anything implying an earlier conversation. A
  person choosing `reengage` themselves is trusted. On a reply, `reengage` as the answer to what they just wrote becomes
  `check_in`; it only fits a planned follow-up after a quiet stretch.
- **Qualify when it's a guess.** Unknown fit or timing calls for `qualify` over a pitch. A `qualify` when fit is strong,
  timing is now and confidence is high gets a "Check:" note; so does a low-confidence pitch.
- **No offer to answer from:** `check_in`, `reengage` (on a planned follow-up) or `none`.
- With a relationship owner on a hand-off check, every message play but `pitch` goes to the owner, like `check_in`.

## Where it runs

| Where | Trigger | What it decides | Stored in |
| --- | --- | --- | --- |
| Campaign step set to **RecruiterBrain picks the play** | The step comes due | One play: `pitch`, `check_in`, `referral_ask`, `reengage`, `qualify`, `wait` (look again in N days), `skip` or `suppress` | `outreach_decisions` |
| Hand-off step with **RecruiterBrain checks first** | The step comes due | Same plays; `pitch` means hand off to the destination campaign | `outreach_decisions` |
| **A LinkedIn reply** | Reply intake, after the reply is labelled | Two actions: respond now, and a future action with a date | `reply_plans` |
| **A planned follow-up comes due** | Daily signals cron | Same two actions, with the planned follow-up in mind | `reply_plans` |
| **A quiet connection** | Daily signals cron | Same two actions for someone who accepted and never wrote back | `reply_plans` (`trigger = 'quiet'`) |

## On replies: two actions

When someone replies on LinkedIn (`lib/campaigns/reply-intake.ts`), the reply is first labelled
(`lib/ai/reply-classifier.ts`, e.g. "Not interested") and routed through the campaign's reply rules (stop, continue,
branch). Then RecruiterBrain (`lib/campaigns/recruiter-brain-replies.ts`) makes two decisions in one model call:

1. **Respond now**: `pitch`, `check_in`, `referral_ask`, `qualify` (a draft that waits in the Unibox and on the Drafts
   page) or `none` (no reply). `reengage` only when a planned follow-up fires.
2. **Future action**: `pitch`, `check_in`, `referral_ask`, `reengage` or `qualify` after 2 to 540 days, with a one-line
   reason, or nothing.

Example: "Not looking for a new role, but would love to stay connected" → respond now with a warm check-in, and
check in again in about 6 months, near when their tenure makes a move likelier.

Rules:

- **Skipped:** unsubscribe (the prospect is marked do not contact), out-of-office (the sequence pauses), do-not-contact
  prospects, email-only threads, and replies the campaign handles with its own branch steps.
- **No offer to answer from** (the campaign has no AI context and the workspace has no AI knowledge): only `check_in`,
  `reengage` (on a planned follow-up) or `none`, so it never writes filler pitches.
- **A new reply cancels the scheduled future action** (`cancelled_by = 'new_reply'`) and RecruiterBrain decides again.
- **When the date comes**, the daily cron (`/api/cron/signals`) runs it again on the conversation. A follow-up draft lands
  in the composer and the conversation moves to Needs reply. If the model fails, it retries the next day.
- **People stay in charge:** change the play on a draft (it is rewritten, and the future action is planned again),
  rewrite with guidance, discard (the future action stays), or change the date or clear it in the Unibox contact panel
  ("RecruiterBrain · next action").

## Quiet connections

Someone who accepted the invitation and never wrote back gets the same two decisions
(`runQuietConnections` in `lib/campaigns/recruiter-brain-replies.ts`, from the daily signals cron):

- **Who:** LinkedIn conversations whose last message is ours, 7 to 45 days old, with no message of theirs ever, no
  enrollment of the prospect still running its steps, no scheduled plan, no pending draft, and no plan made since our last
  message (each silence is looked at once). Do-not-contact and resting people are skipped. At most 50 a run.
- **Decides:** a nudge now (`check_in`, `qualify`, `pitch` or `referral_ask`, never `reengage`: they haven't spoken
  yet) or `none`, and when to try again. A nudge must bring something new; `none` when they've had 2 or more messages
  already, timing is later or fit is weak.
- **Lands** like a planned follow-up: the draft in the composer, the conversation in Needs reply, a timeline line
  ("Connected but quiet after N messages"). Sending a nudge starts a new silence; unanswered messages count toward the
  outreach rest, which ends the nudging.

## Code map

| Piece | File |
| --- | --- |
| Prompts, schemas, model calls (steps and replies) | `src/lib/ai/recruiter-brain.ts` |
| Reply play names, shared with the browser | `src/lib/campaigns/recruiter-brain-plays.ts` |
| Campaign steps: decide, apply, rerun | `src/lib/campaigns/drafts.ts` (`recruiterBrainForStep`, `rerunRecruiterBrain`) |
| Replies: decide, apply, fire due follow-ups, reschedule | `src/lib/campaigns/recruiter-brain-replies.ts` |
| Waking waiting leads and follow-ups on events | `src/lib/intel/signals.ts`, `src/lib/intel/wake.ts`, `src/lib/intel/role-wakes.ts`, `src/lib/ai/role-screen.ts` |
| Unibox timeline line and next-action panel | `src/app/(app)/unibox/recruiter-brain.tsx` |
| People, suppression, rules before RecruiterBrain | `src/lib/people/index.ts`, `src/lib/people/policy.ts` |
| Fit and timing, consistency checks | `src/lib/campaigns/recruiter-brain-assessment.ts`, `src/components/drafts/assessment.tsx` |
| Relationship memory | `src/lib/people/memory.ts`, `src/lib/ai/memory-extractor.ts`, `src/lib/people/fact-kinds.ts` |
| Tests | `tests/unit/intel.test.ts` (steps), `tests/unit/recruiter-brain-replies.test.ts` (replies), `tests/unit/outreach-rest.test.ts`, `tests/unit/memory.test.ts`, `tests/unit/event-waits.test.ts`, `tests/unit/new-plays.test.ts`, `tests/db/people.test.ts`, `tests/db/outreach-rest.test.ts` |

## Stored names

Database values are kept as they were so existing data and API clients keep working:

| Concept | Stored as |
| --- | --- |
| A step that uses RecruiterBrain | `campaign_steps.ai_mode = 'smart'` |
| A step decision | `outreach_decisions` row (`play`, `reason`, `revisit_at`, `status`) |
| A reply decision (both actions) | `reply_plans` row (`now_play`, `reason`, `next_play`, `next_at`, `next_reason`, `status`) |
| Its draft | `ai_drafts` with `play`, and `decision_id` (steps) or `reply_plan_id` (replies) |
| Timeline entry in the Unibox | `inbox_events.kind = 'recruiter_brain'` |
| Activity feed | `ai_play_wait`, `ai_play_skip`, `recruiter_brain_reply`, `live_conversation_heads_up` |
| Fit and timing | `outreach_decisions.assessment`, `reply_plans.assessment` (JSON) |
| Relationship memory | `person_facts` (`status`: active, superseded, retracted); `reply_classifications.memory_at` |
| A send held for a rest | `sending_jobs.last_error = 'outreach_rest'` (cancelled, revived when the rest ends) |
| Log keys | `recruiter_brain.*` |

## Roadmap

1. [x] One person record across all workspaces
2. [x] Global suppression, separate from skip
3. [x] Rules layer before RecruiterBrain: cooldowns count only unanswered outreach across all workspaces (3 unanswered: 90
   days, 5: 180 days); a live Andy/Drew conversation never blocks a client, but the client sender sees it and the owner
   gets a heads-up
4. [x] Relationship memory: structured facts per person (confirmed or inferred, source, observed, expiry)
5. [x] Fit and timing judged separately, as bands, with evidence, confidence, unknowns and risks
6. [x] Event-driven waits: job change, anniversary, company news, a matching role in any workspace, the person writing
7. [x] New plays: `reengage` (needs history) and `qualify` (ask before pitching)

Later: business development (people who become hiring managers), learning from interview and placement outcomes, and
matching people to roles across the network with embeddings (pgvector in the same database).

## Not yet

- Email replies (Instantly threads) are labelled and routed but RecruiterBrain doesn't draft for them: AI drafts need a
  LinkedIn sender today.
- A reply on another channel doesn't cancel a LinkedIn conversation's scheduled follow-up, though RecruiterBrain sees it
  in the history when the date comes.
