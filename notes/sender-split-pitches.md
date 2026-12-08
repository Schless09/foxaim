# Recruiter pitches for Andy and Drew (sender split)

Drafts for the "When they accept" steps of the SDR campaigns, so Andy and Drew pitch their own
accepted leads instead of handing them off to Nirat or Tamir. Every other sender keeps the hand-off.

Each campaign's "When they accept" steps become:

| # | Step | Runs for | Wait |
|---|------|----------|------|
| 1 | Hand off (existing, same target) | All senders except Andy, Drew | 30 min (unchanged) |
| 2 | Message: pitch | Only Andy, Drew | 1 hour after they accept |
| 3 | Message: follow-up | Only Andy, Drew | 3 days (Procense: 2 days 2 hours, as Nirat's) |

Step 2's wait counts from the acceptance, because step 1 doesn't run for Andy's and Drew's leads.

The facts come only from Nirat's and Tamir's messages and the invite notes, rewritten in the
recruiter's voice ("they're hiring", not "I'm hiring"). The invite note already named the role, so
step 2 opens by following up on it. Both steps end with Andy's calendar link (the Procense or HealthLeap one), for Drew's leads too, worded
so it reads right from either sender. `{{personalization_line}}` is left out: SDR prospects may not
have that field, and leads missing a required variable are skipped.

---

## Procense_Full-stack SWE

### Step 2: pitch (1 hour)

```
{SPIN}Thanks for connecting, {{first_name}}.|Great to connect, {{first_name}}!{ENDSPIN} Here's a bit more on the Procense role I mentioned.

{SPIN}They're building AI software and hardware for process manufacturers, replacing a lot of the paper and manual work that still runs factories.|They're building an AI-native platform to modernize how process manufacturers run their factories, bringing together software, hardware, and AI.{ENDSPIN}

{SPIN}They're already live in 5 plants (with 2 more on the way), working with customers like Dr. Squatch, Johnson & Johnson, and Ameripouch.|They've deployed across 5 manufacturing plants, with 2 more on the way and customers including Dr. Squatch, Johnson & Johnson, and Ameripouch.{ENDSPIN} They're backed by SNR Ventures (Kevin Mahaffey) and Jerry Yang (co-founder of Yahoo).

They're looking for a full-stack engineer who wants real ownership and the chance to build products used daily by some of the world's largest manufacturers.

{SPIN}Open to a quick intro call?|Worth a quick call to see if it's a fit?{ENDSPIN} You can grab a time here: cal.com/andy-schuessler-8slckh/recruiter-call
```

### Step 3: follow-up (2 days 2 hours)

```
{SPIN}One thing worth mentioning: you don't need manufacturing experience.|Also, in case you were wondering, manufacturing experience isn't a prerequisite.{ENDSPIN}

{SPIN}Procense is an 8-person team at mid-six-figure ARR, so this isn't a role where you'd own one tiny piece of a huge system.|It's still a small team of 8, already at mid-six-figure ARR, so there's real room to shape both the product and the technical direction.{ENDSPIN}

Chris, who runs engineering, wants someone who's strong technically, likes moving fast, and cares about the product they're building.

{SPIN}If you're curious, grab a time for a quick intro call:|Open to a quick call to hear more? Here's the link to book:{ENDSPIN} cal.com/andy-schuessler-8slckh/recruiter-call
```

---

## HealthLeap campaigns

The four HealthLeap campaigns share the follow-up and most of the pitch. Only the role
paragraph changes.

### Step 2: pitch (1 hour)

```
{SPIN}Thanks for connecting, {{first_name}}!|Great to connect, {{first_name}}.{ENDSPIN} Here's a bit more on the HealthLeap role I mentioned.

<ROLE PARAGRAPH>

{SPIN}They're live in 40+ hospitals and just closed a $38M Series A with Sequoia, First Round and Hummingbird.|They're now live in 40+ hospitals after closing a $38M Series A with Sequoia, First Round and Hummingbird.|They've reached 40+ hospitals and just raised a $38M Series A led by Sequoia, First Round and Hummingbird.{ENDSPIN} The role is {SPIN}in person in SF|based in their SF office|an in-person role in San Francisco{ENDSPIN} and pays up to $275K plus equity.

{SPIN}Open to a quick intro call?|Worth a quick call this week to see if it's a fit?|Open to a quick chat about it?{ENDSPIN} You can grab a time here: cal.com/healthleap-andrew-schuessler/intro
```

Role paragraph per campaign:

- **HealthLeap_Engineering - Generic** and **HealthLeap_Full-stack SWE**
  ```
  They're hiring engineers to build end-to-end products that change how clinicians deliver care.
  ```
- **HealthLeap_Forward Deployed Engineer**
  ```
  They're looking for forward deployed engineers to work directly with hospitals, get their AI into clinical workflows, and make sure it works for the clinicians using it.
  ```
- **HealthLeap_Data Engineer**
  ```
  They're looking for a senior data engineer to own the pipelines that turn messy data from 40+ hospitals into the signals their models run on.
  ```

### Step 3: follow-up (3 days)

```
Two things that make HealthLeap stand out.

1. The impact. When they flag patients first, those patients get care sooner and go home sooner. At Penn Medicine, patients they flagged first went home almost 2 days sooner on average. healthleap.ai/evidence

2. The data. They have {SPIN}rare access to hospital data, and it's opening up more than they can keep up with|rare access to hospital data that's creating more opportunities than they can pursue{ENDSPIN}. They started with malnutrition, and hospitals are now asking them to expand into {SPIN}brain, lung and skin conditions|brain, lung and skin health{ENDSPIN}. The team has doubled in the last six months and still can't keep up.

{SPIN}If you're curious, grab a time for a quick intro call:|If any of that sounds interesting, here's the link to book a quick call:{ENDSPIN} cal.com/healthleap-andrew-schuessler/intro
```
