# FoxAim public API (v1)

Base URL: `https://foxaim.vercel.app/api/v1`

Use it to read campaigns and add LinkedIn prospects to them from scripts,
automation tools, or AI clients (Claude, Cursor, Codex).

## Authentication

Create a key in FoxAim (Settings → API keys). Keys look like `fxa_...` and are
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
| `campaigns:read` | `GET /campaigns`, `GET /campaigns/:id` |
| `prospects:write` | `POST /campaigns/:id/prospects` |
| `prospects:read` | Reserved for upcoming prospect lookups |

Rate limit: 120 requests per minute per key. Over the limit you get `429` with a
`Retry-After` header.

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
| 404 | `campaign_not_found` |
| 409 | `campaign_closed` (completed or archived) |
| 413 | `batch_too_large` |
| 429 | `rate_limited` |
| 500 | `internal_error` |

## Endpoints

### `GET /me`

Which workspace, scopes and user the key acts as. Good for testing a key.

### `GET /campaigns`

Query: `status` (`draft|active|paused|completed|archived`), `include_archived`
(`true|false`, default false), `limit` (1 to 200, default 100).

```json
{ "campaigns": [{ "id": "…", "name": "Founders", "status": "active", "accepts_prospects": true, "created_at": "…", "launched_at": "…" }] }
```

### `GET /campaigns/:id`

The campaign, its sequence, and which personalization variables prospects need.

```json
{
  "campaign": { "id": "…", "name": "Founders", "status": "active", "accepts_prospects": true,
                "sending": "Active: new prospects are assigned to a sender and start …",
                "prospect_count": 120, "sender_count": 2, "schedule": { … },
                "triggers": { "on_accept": "branch", "on_not_accepted": "stop", "invite_timeout_days": 30,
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

`reply_routes` maps a reply's AI-detected intent (`interested`, `question`, `not_now`, `referral`,
`not_interested`, `out_of_office`, `unsubscribe`, `other`) to `channel` (use the LinkedIn / email reply
trigger), `stop`, `continue`, `branch` (run the `intent_<intent>` track) or, for `out_of_office`, `snooze`.
Intents not listed use their default: `snooze` for out of office, `stop` for unsubscribe, `channel` otherwise.

Prospects missing a `required` variable are skipped when the message is sent.
Send custom variables in `custom_fields`.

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

Response (`201`, or `200` for dry runs):

```json
{
  "dry_run": false,
  "campaign": { "id": "…", "name": "Founders", "status": "active", "sending": "…" },
  "summary": { "received": 5, "valid": 3, "invalid": 1, "duplicates_in_request": 1, "created": 2, "existing": 1,
               "added_to_campaign": 2, "already_in_campaign": 1, "missing_variables": 1 },
  "errors": [{ "index": 3, "linkedin_url": "https://example.com/x", "error": "Not a linkedin.com URL: …" }],
  "duplicates": [{ "index": 4, "linkedin_url": "https://www.linkedin.com/in/jane-doe" }],
  "missing_variables": [{ "linkedin_url": "https://www.linkedin.com/in/sam", "missing": ["pain_point"] }]
}
```

Behaviour:

- Prospects are deduplicated by LinkedIn URL across the workspace, and nobody is
  enrolled in the same campaign twice, so retrying a request is safe.
- Existing prospects are reused as they are. Their custom fields are updated
  from the request, but standard fields (name, company, …) are not overwritten.
- Adding prospects never launches or resumes a campaign. In a draft or paused
  campaign they wait until someone starts it in FoxAim.
- `missing_variables` is based on the data in the request.
