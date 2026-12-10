-- RecruiterBrain step 5: fit and timing judged separately from the play.
-- See notes/recruiter-brain.md ("Fit and timing").
-- {fit, fit_evidence, timing, timing_evidence, confidence, unknowns, risks, warnings};
-- warnings are mismatches between the play and the assessment, found in code.
alter table public.outreach_decisions add column if not exists assessment jsonb;
alter table public.reply_plans add column if not exists assessment jsonb;
