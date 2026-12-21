# Recruitcha GTM public API (v1)

Base URL: `https://gtm.recruitcha.com/api/v1`

Use it to read campaigns and add LinkedIn prospects to them from scripts,
automation tools, or AI clients (Claude, Cursor, Codex).

## Authentication

Create a key in Recruitcha GTM (Settings → API keys). Keys look like `fxa_...` and are
shown once. Send the key on every request:

```
Authorization: Bearer fxa_...
```

`X-API-Key: fxa_...` also works. OAuth access tokens (`fxat_...`) from apps
connected through the MCP "Connect" flow work the same way (see the [MCP docs](mcp.md)). Optionally send `X-FoxAim-Client: my-script`
so the key's "last used by" shows something meaningful.

A key acts on behalf of the person who created it, in one workspace. It stops
working if they lose the manager role there, or when it is revoked or expires.

| Scope | Allows |
|---|---|
| `campaigns:read` | `GET /campaigns`, `GET /campaigns/:id`, `GET /templates` |
| `campaigns:write` | `POST /campaigns`, `PUT /campaigns/:id/steps` (draft campaigns only; launching stays in the app) |
| `prospects:read` | `GET /prospects`, `GET /network` |
| `prospects:write` | `POST /campaigns/:id/prospects`, `POST /prospects/tags`, `POST /prospects/emails` |

Rate limit: 120 requests per minute per key. Over the limit you get `429` with a
`Retry-After` header.

## OpenAPI

A machine-readable OpenAPI 3.1 spec is published at
`https://gtm.recruitcha.com/api/v1/openapi.json` (no key needed). Import it into
Postman, Zapier, Make or an SDK generator. It is generated from the same
definitions as the API and the MCP tools, so it is always current.

## Errors

Every error has the same shape and a `x-request-id` response header:

```json
{ "error": { "code": "validation_error", "message": "prospects.0.linkedin_url: Required", "details": [...] } }
```

| Status | `code` |
|---|---|
| 400 | `validation_error` |
| 401 | `unauthorized` |
| 403 | `insufficient_scope`, `forbidden` |
| 404 | `campaign_not_found`, `not_found` (unknown endpoint) |
| 405 | `method_not_allowed` |
| 409 | `campaign_closed` (completed or archived) |
| 413 | `batch_too_large` |
| 429 | `rate_limited` |
| 500 | `internal_error` |

## Endpoints

### `GET /me`

Which workspace, scopes and user the key acts as. Good for testing a key.

### `GET /campaigns`

Query: `status` (`draft|active|paused|completed|archived`), `audience`
(`recruiting|business_development`), `include_archived` (`true|false`, default
false), `limit` (1 to 200, default 100).

Every campaign has an `audience`: `recruiting` campaigns reach candidates,
`business_development` campaigns reach hiring managers and potential clients.
Campaigns created before audiences existed return `null` until someone sets it.

```json
{ "campaigns": [{ "id": "…", "name": "Founders", "status": "active", "audience": "business_development", "accepts_prospects": true, "created_at": "…", "launched_at": "…" }] }
```

### `GET /campaigns/:id`

The campaign, its sequence, and which personalization variables prospects need.

```json
{
  "campaign": { "id": "…", "name": "Founders", "status": "active", "audience": "business_development",
                "accepts_prospects": true,
                "sending": "Active: new prospects are assigned to a sender and start …",
                "prospect_count": 120, "sender_count": 2, "schedule": { … },
                "triggers": { "on_accept": "branch", "on_not_accepted": "stop", "invite_timeout_days": 10, "withdraw_on_timeout": true,
                              "on_linkedin_reply": "stop", "on_email_reply": "branch",
                              "reply_routes": { "interested": "branch", "out_of_office": "snooze" } } },
  "variables": {
    "used": ["company", "first_name", "pain_point"],
    "standard": ["company", "first_name"],
    "custom": ["pain_point"],
    "required": ["first_name", "pain_point"],
    "fallbacks": { "company": "your team" },
    "policy": "fallback"
  },
  "steps": [
    { "track": "main", "position": 0, "action": "connection_request", "delay_minutes": 0, "body": "Hi {{first_name}} …" },
    { "track": "accepted", "position": 1, "action": "email", "delay_minutes": 0, "subject": "Great to connect", "body": "…" }
  ]
}
```

`track` says which part of the campaign a step belongs to: `main` (the sequence every prospect starts
on), or the steps a trigger starts: `accepted` (invitation accepted), `not_accepted` (no acceptance
after `invite_timeout_days`), `linkedin_reply` or `email_reply`. A trigger set to `branch` runs its
track; `stop` ends the prospect's sequence; `continue` (acceptance and replies) keeps the main sequence going.
A trigger step's `senders` is `null` when it runs for every sender, or `{ "mode": "only" | "except", "account_ids": [...] }`
when it runs only for leads of those LinkedIn accounts (or for everyone else). Leads of other senders skip the step.
With `withdraw_on_timeout` (the default for new campaigns), an invitation still pending after
`invite_timeout_days` is also withdrawn on LinkedIn, within the sender's working hours and daily limits.

`reply_routes` maps a reply's AI-detected intent (`interested`, `question`, `not_now`, `referral`,
`not_interested`, `out_of_office`, `unsubscribe`, `other`) to `channel` (use the LinkedIn / email reply
trigger), `stop`, `continue`, `branch` (run the `intent_<intent>` track) or, for `out_of_office`, `snooze`.
Intents not listed use their default: `snooze` for out of office, `stop` for unsubscribe, `channel` otherwise.

Prospects missing a `required` variable are skipped when the message is sent.
Send custom variables in `custom_fields`.

### `POST /campaigns`

Create a **draft** campaign, optionally with its sequence. Needs `campaigns:write`.
Nothing is sent: a person reviews the campaign, adds senders and launches it in the app.

```bash
curl -X POST "$FOXAIM_URL/api/v1/campaigns" \
  -H "Authorization: Bearer $FOXAIM_KEY" -H "Content-Type: application/json" \
  -d '{
    "name": "Atlas | Founding Head of Engineering",
    "audience": "recruiting",
    "steps": [
      { "action": "connection_request", "delay_minutes": 0, "body": "Hi {{first_name}}, ..." },
      { "action": "message", "track": "accepted", "delay_minutes": 0, "body": "Thanks for connecting ..." }
    ],
    "triggers": { "on_accept": "branch" }
  }'
```

| Field | Notes |
|---|---|
| `name` | Required, up to 120 characters. |
| `audience` | Required: `recruiting` or `business_development`. |
| `description` | Optional. |
| `steps` | Optional. Without it the campaign gets a short starter sequence. Each step: `action` (`connection_request`, `message`, `profile_visit`, `inmail`, `email`), `delay_minutes`, `body`, `subject` (inmail and email), `track` (default `main`). Hand-off and Instantly steps are set up in the app. |
| `triggers` | Optional: `on_accept`, `on_not_accepted`, `invite_timeout_days`, `on_linkedin_reply`, `on_email_reply`. |

Returns `201` with the campaign in the `GET /campaigns/:id` shape, plus `warnings` (for example a
connection note over LinkedIn's 200 character free-account limit). An invalid sequence returns `400`
`validation_error` with the problems in `details`.

### `PUT /campaigns/:id/steps`

Replace a **draft** campaign's whole sequence (and optionally its triggers). Needs `campaigns:write`.
A campaign that has been launched returns `409 campaign_not_draft`: edit it in the app instead.

Body: `steps` (same shape as above), `triggers` (optional), `dry_run` (default `false`). With
`"dry_run": true` nothing is saved: the response has `valid`, `errors`, `warnings` and a `preview`
of every step rendered for a sample prospect.

### `POST /campaigns/:id/prospects`

Add up to 500 prospects per request.

```bash
curl -X POST "$FOXAIM_URL/api/v1/campaigns/$CAMPAIGN_ID/prospects" \
  -H "Authorization: Bearer $FOXAIM_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "dry_run": true,
    "tag": "From Claude",
    "prospects": [
      { "linkedin_url": "https://www.linkedin.com/in/jane-doe", "first_name": "Jane", "company": "Acme",
        "custom_fields": { "pain_point": "hiring" } }
    ]
  }'
```

| Field | Notes |
|---|---|
| `prospects[].linkedin_url` | Required. `linkedin.com/in/...` or Sales Navigator lead URLs. |
| `prospects[].first_name`, `last_name`, `company`, `job_title`, `email` | Optional. |
| `prospects[].custom_fields` | Optional object. Keys are normalized (`"Pain Point"` → `pain_point`). |
| `dry_run` | Default `false`. When `true`, nothing is written and a message `preview` is returned. |
| `tag` | Optional tag applied to every prospect. |
| `first_degree` | `keep` (default), `split` or `skip`. What to do with leads who are already 1st-degree LinkedIn connections of someone on your team. See below. |
| `split_campaign_id` | With `split`: an existing message-only campaign to move them into, instead of creating one. |
| `split_campaign_name` | With `split`: name for the new campaign. Default `"<campaign> · 1st connections"`. |

Response (`201`, or `200` for dry runs):

```json
{
  "dry_run": false,
  "campaign": { "id": "…", "name": "Founders", "status": "active", "sending": "…" },
  "summary": { "received": 5, "valid": 3, "invalid": 1, "duplicates_in_request": 1, "created": 2, "existing": 1,
               "added_to_campaign": 2, "already_in_campaign": 1, "skipped_already_replied": 0, "missing_variables": 1,
               "first_degree": 1, "recently_contacted": 1 },
  "first_degree": {
    "count": 1, "connected_to_campaign_sender": 0, "mode": "keep", "handled": "kept in this campaign",
    "by_teammate": [{ "account_id": "…", "name": "Sarah", "count": 1, "is_campaign_sender": false, "is_primary_sender": true }],
    "primary_sender": { "account_id": "…", "name": "Sarah", "usable": true },
    "still_syncing": [],
    "prospects": [{ "linkedin_url": "https://www.linkedin.com/in/jane-doe", "connected_to": ["Sarah"] }],
    "suggestion": "1 of these leads are already 1st-degree connections (1 with Sarah). …"
  },
  "recently_contacted": {
    "days": 45, "count": 1, "will_skip": 1,
    "by_account": [{ "account_id": "…", "name": "Amy", "count": 1, "is_campaign_sender": false }],
    "prospects": [{ "linkedin_url": "https://www.linkedin.com/in/sam", "contacted_by": "Amy", "at": "2026-11-20T10:00:00Z", "is_campaign_sender": false }],
    "suggestion": "1 lead was contacted by one of your accounts in the last 15 days (1 by Amy). It will be skipped when it's its turn, …"
  },
  "errors": [{ "index": 3, "linkedin_url": "https://example.com/x", "error": "Not a linkedin.com URL: …" }],
  "duplicates": [{ "index": 4, "linkedin_url": "https://www.linkedin.com/in/jane-doe" }],
  "missing_variables": [{ "linkedin_url": "https://www.linkedin.com/in/sam", "missing": ["pain_point"] }]
}
```

Behaviour:

- Anyone who already replied to us is never enrolled: a reply in any FoxAim
  campaign, or an Aimfox or Instantly conversation in Wilbur's unibox (matched
  on LinkedIn URL or email). They're counted in `skipped_already_replied`. If
  Wilbur can't be read, the request fails and nobody is added.
- Prospects are deduplicated by LinkedIn URL across the workspace, and nobody is
  enrolled in the same campaign twice, so retrying a request is safe.
- Existing prospects are reused as they are. Their custom fields are updated
  from the request, but standard fields (name, company, …) are not overwritten.
- Adding prospects never launches or resumes a campaign. In a draft or paused
  campaign they wait until someone starts it in Recruitcha GTM.
- `missing_variables` is based on the data in the request.

#### Leads another account contacted recently

Every request also reports `recently_contacted`: leads one of your sender
accounts sent a connection request, message or InMail to within the workspace's
contact cooldown (Settings, 15 days by default). A campaign never lets a second
account contact the same person inside that window. If the account that
contacted them sends for this campaign, they're assigned to it; otherwise
(`will_skip`) they're skipped at send time with the reason.

#### Leads your team is already connected to

Every request checks the leads against the LinkedIn connections of every account
in the workspace, and `first_degree` reports who is already connected to whom.
`first_degree` in the request decides what happens to them:

- `keep`: they're added to this campaign. When a connected teammate is a sender
  on it, they're assigned to that teammate and the connection request step is
  skipped. Otherwise they may get a connection request from someone else, which
  `suggestion` points out.
- `split`: they go into a separate message-only campaign (the source sequence
  without its connection requests), each assigned to the teammate who knows them.
  A new campaign is created as a draft and is never launched for you. Leads
  connected only to teammates who can't send right now stay in this campaign.
  A dry run reports what would happen as `split`.
- `skip`: they're left out.

**Primary sender.** On the LinkedIn Accounts page, a manager can mark one account
as the workspace's primary sender ("Make primary sender"). When several teammates
are connected to a lead, the primary sender takes it whenever it can send
(connected, not paused). If it can't, or isn't connected to that lead, the lead
goes to another connected teammate: a sender on the campaign first, then
whoever has the lightest load. In a regular campaign the same rule applies among
that campaign's senders. Leads nobody knows are still assigned round robin.

Each account's full connection list is imported in the background after it is
connected. Until that finishes, the account is listed in `still_syncing` and
the check may miss some connections. Recruitcha GTM still checks each lead's connection
status before sending, so nobody connected to the assigned sender gets a
connection request.

### `GET /prospects`

Look up prospects by LinkedIn URL, text, campaign or tag. Returns each one's
tags, custom fields and campaign enrollments. Needs `prospects:read`.

Query: `linkedin_url` (exact profile), `query` (searches name, company, job
title and email), `campaign_id`, `tag`, `limit` (1 to 100, default 25).
Filters combine.

```bash
curl -H "Authorization: Bearer $FOXAIM_API_KEY" \
  "https://gtm.recruitcha.com/api/v1/prospects?linkedin_url=linkedin.com/in/jane-doe"
```

```json
{
  "count": 1,
  "prospects": [{
    "id": "…", "first_name": "Jane", "last_name": "Doe", "linkedin_url": "https://www.linkedin.com/in/jane-doe",
    "company": "Acme", "job_title": "CTO", "email": null,
    "tags": ["From Claude"], "custom_fields": { "pain_point": "hiring" },
    "campaigns": [{ "campaign_id": "…", "name": "Founders", "status": "in_progress", "connection_status": "pending" }]
  }]
}
```

An enrollment `status` of `handed_off` means someone on your team wrote to the
person directly (from the Unibox or from LinkedIn), so Foxaim stopped that
person's automated steps in every campaign.

### `GET /network`

Search everyone your team is connected to on LinkedIn. One entry per person,
with the teammates who know them. Needs `prospects:read`.

Query: `query` (name, headline or username), `headline` (words that must all
appear in the headline, e.g. `VP Sales Stripe`), `title` (words in the current
job title parsed from the headline), `company` (words in the current company,
as the headline names it or as matched), `location`, `industry`,
`company_size` (repeat for several: `1-10`, `11-50`, `51-200`, `201-500`,
`501-1000`, `1001-5000`, `5001-10000`, `10001+`), `funding_stage` (repeat for
several: `pre_seed`, `seed`, `series_a`, `series_b`, `series_c`,
`series_d_plus`, `growth`, `public`, `private_equity`, `acquired`,
`bootstrapped`, `other`), `company_industry` (words in the matched company's
industries), `min_match_confidence` (`high`, `medium` or `low`),
`company_layoffs_since` (ISO date: only people whose matched company had a
tech layoff announced since then, from California WARN notices and
Layoffs.fyi; Bay Area layoffs only unless `company_layoffs_anywhere=true`. It
says the company cut jobs, not that the person was affected), `linkedin_url`,
`teammate_account_id`, `connected_after` / `connected_before` (ISO dates),
`status` (`not_in_foxaim`, `prospect`, `in_campaign`, `not_in_campaign`,
`has_conversation`, `no_conversation`), `min_teammates` (2 = shared
connections), `sort` (`recent`, `oldest`, `name`, `most_shared`), `limit` (1 to
100, default 25), `offset`.

Example: `GET /network?title=vp%20sales&funding_stage=seed&funding_stage=series_a&min_match_confidence=medium`

```json
{
  "total": 1,
  "people": [{
    "provider_id": "ACoAAB…", "name": "Jane Doe", "headline": "VP Sales at Acme",
    "location": "San Francisco Bay Area", "industry": "Software Development",
    "title": "VP Sales",
    "company": {
      "name": "Acme", "past_companies": [],
      "match": {
        "name": "Acme Inc.", "domain": "acme.com", "linkedin_url": "https://www.linkedin.com/company/acme",
        "size": "51-200", "funding_stage": "series_a", "industries": ["Software Development"],
        "location": "San Francisco, CA", "confidence": "high"
      }
    },
    "profile_url": "https://www.linkedin.com/in/jane-doe", "connected_at": "2024-03-02T…",
    "teammates": [{ "account_id": "…", "name": "Sarah" }],
    "prospect": { "id": "…", "campaigns": [{ "campaign_id": "…", "name": "Founders", "status": "in_progress" }] },
    "conversations": [{ "conversation_id": "…", "account_id": "…", "teammate": "Sarah", "last_message_at": null }]
  }]
}
```

Title and company come from the headline ("VP Sales at Acme", "Engineer @
Acme", "Founder of Acme"); headlines that don't name a company the usual way
get `company.name: null` rather than a guess, and past companies ("ex-Google")
are listed separately. The company is matched by name to company data (size,
funding, industries) refreshed daily. `confidence` is `high` when exactly one
company has that name, `medium` when industry or location picked between
several or the name is a very close spelling, and `low` when it stayed
ambiguous. Size, funding and company-industry filters only return matched
people.

Each LinkedIn account's connections are imported once when it is connected,
spread out at random through the day (about 1,500 a day, within Unipile's
recommended limits), and every new connection is added as it happens.

### `POST /prospects/tags`

Add tags to existing prospects. Tags are created if needed; existing tags stay.
Needs `prospects:write`.

```json
{ "linkedin_urls": ["https://www.linkedin.com/in/jane-doe"], "prospect_ids": [], "tags": ["Hot lead"] }
```

Send `prospect_ids`, `linkedin_urls` or both (up to 500 each) and 1 to 10 `tags`.
Response: `{ "tagged": 1, "tags": ["Hot lead"], "not_found": [] }`.

### `POST /prospects/emails`

Store email addresses on existing prospects. Needs `prospects:write`.

```json
{ "prospects": [{ "linkedin_url": "https://www.linkedin.com/in/jane-doe", "email": "jane@example.com" }], "overwrite": false }
```

Identify each prospect by `prospect_id` or `linkedin_url` (up to 500 per call).
By default only missing emails are filled; `overwrite: true` replaces existing
ones. Prospects waiting on a campaign's "Add to Instantly" step for an email
resume right away, so this leads to real email outreach.
Response: `{ "updated": 1, "unchanged": 0, "kept_existing": 0, "resumed": 1, "invalid_emails": [], "not_found": [] }`.

### `GET /templates`

Saved message templates (connection notes, messages, InMails), newest first.
Needs `campaigns:read`.

Query: `kind` (`connection_request`, `message`, `inmail`, `general`), `query`
(searches names), `limit` (1 to 200, default 100).
