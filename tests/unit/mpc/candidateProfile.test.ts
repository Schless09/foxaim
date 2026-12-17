import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { RoleFamily } from "@/lib/mpc/shared/role-families";
import {
  EMPTY_MPC_CANDIDATE_FILTERS,
  applyMpcAnswer,
  applyMpcAnswers,
  carryRecruiterFacts,
  dismissInProcessCompany,
  experienceSummary,
  experienceTags,
  filterMpcCandidates,
  mpcActiveFilterCount,
  formatExperienceDates,
  formatMpcMoney,
  isMpcFieldId,
  mergeBuiltMpcCandidateProfile,
  mpcCompanySizeBands,
  mpcFieldInitial,
  mpcRoleFilterOptions,
  mpcLocationFilterOptions,
  mpcCandidateFacets,
  normalizeMpcCandidateProfile,
  openMpcQuestions,
  readMpcAnswers,
  readStoredMpcCandidateProfile,
} from "@/lib/mpc/candidateProfile";
import { withMpcReviewPending } from "@/lib/mpc/intakeReview";
import { MPC_SIGNAL_SETTINGS_OFF, MPC_SIGNAL_SETTINGS_ON } from "@/lib/mpc/signalSettings";

const known = (value: unknown, source = "transcript") => ({ value, state: "known", evidence: "quote", source });

describe("normalizeMpcCandidateProfile evidence guardrail", () => {
  it("drops values without evidence to unknown, so a guess never scores", () => {
    const profile = normalizeMpcCandidateProfile({
      specialism: { value: "Backend engineer", state: "known", evidence: "", source: "resume" },
      level: { value: "senior", state: "inferred", evidence: "", source: "resume" },
      location: known("Chicago, IL", "resume"),
    });
    assert.equal(profile.specialism.state, "unknown");
    assert.equal(profile.specialism.value, null);
    assert.equal(profile.level.state, "unknown");
    assert.equal(profile.location.value, "Chicago, IL");
  });

  it("normalizes enums and size bands the way the model tends to write them", () => {
    const profile = normalizeMpcCandidateProfile({
      level: known("Senior", "resume"),
      wants: {
        stages: known(["Series A", "seed", "unicorn"]),
        work_model: known(["Remote", "on-site"]),
        company_sizes: known(["11-50", "huge"]),
      },
      experience: [
        {
          title: "Founding Engineer",
          company: "Carely",
          stage: { value: "Seed", state: "known", evidence: "seed-stage health tech", source: "resume" },
          industry: "Health tech",
          company_size: "11-50",
          founding: true,
          team_size: 4,
        },
      ],
    });
    assert.equal(profile.level.value, "senior");
    assert.deepEqual(profile.wants.stages.value, ["series_a", "seed"]);
    assert.deepEqual(profile.wants.work_model.value, ["remote", "onsite"]);
    assert.deepEqual(profile.wants.company_sizes.value, ["11-50"]);
    assert.deepEqual(experienceTags(profile.experience[0]), ["Founding team", "Seed stage", "Health tech", "11–50 employees", "Led 4"]);
  });

  it("never keeps a visa need inferred from the call; only stated, resume-country or recruiter", () => {
    const fromCall = normalizeMpcCandidateProfile({
      logistics: { needs_sponsorship: { value: true, state: "inferred", evidence: "accent", source: "transcript" } },
    });
    assert.equal(fromCall.logistics.needs_sponsorship.state, "unknown");

    const fromResume = normalizeMpcCandidateProfile({
      logistics: {
        needs_sponsorship: { value: true, state: "inferred", evidence: "Lives in Berlin, wants NYC only", source: "resume" },
      },
    });
    assert.equal(fromResume.logistics.needs_sponsorship.value, true);

    const stated = normalizeMpcCandidateProfile({ logistics: { needs_sponsorship: known(false) } });
    assert.equal(stated.logistics.needs_sponsorship.value, false);
  });

  it("keeps a stated empty list (not interviewing elsewhere) but not an unstated one", () => {
    const stated = normalizeMpcCandidateProfile({ logistics: { other_processes: known([]) } });
    assert.equal(stated.logistics.other_processes.state, "known");
    assert.deepEqual(stated.logistics.other_processes.value, []);
    const inferred = normalizeMpcCandidateProfile({
      logistics: { other_processes: { value: [], state: "inferred", evidence: "x", source: "transcript" } },
    });
    assert.equal(inferred.logistics.other_processes.state, "unknown");
  });

  it("drops in-process companies without a concrete status so a passing mention never blocks a pitch", () => {
    const profile = normalizeMpcCandidateProfile({
      companies_in_process: [
        { company: "Anthropic", status: "other", evidence: "for example, Anthropic... that's lower" },
        { company: "Open Whisper", status: "pitched", evidence: "The company is called Open Whisper" },
        { company: "DeepScribe", status: "declined", evidence: "it would be a 90 commute for me" },
      ],
    });
    assert.deepEqual(
      profile.companies_in_process.map((row) => `${row.company}:${row.status}`),
      ["Open Whisper:pitched", "DeepScribe:declined"]
    );
  });

  it("ignores fields the model should never return (age, gender)", () => {
    const profile = normalizeMpcCandidateProfile({ age: 52, gender: "female", headline: "Backend lead" });
    assert.equal("age" in profile, false);
    assert.equal("gender" in profile, false);
    assert.equal(profile.headline, "Backend lead");
  });

  it("reads the stored profile from profile_json and returns null before one is built", () => {
    assert.equal(readStoredMpcCandidateProfile({ skills: [] }), null);
    assert.equal(readStoredMpcCandidateProfile(null), null);
    assert.equal(readStoredMpcCandidateProfile({ candidate_profile: { headline: "x" } })?.headline, "x");
    // foxaim stores the profile flat.
    assert.equal(readStoredMpcCandidateProfile(normalizeMpcCandidateProfile({ headline: "flat" }))?.headline, "flat");
    assert.deepEqual(
      readStoredMpcCandidateProfile({ candidate_profile: { match_priority: ["stage", "industry"] } })?.match_priority,
      ["stage", "industry"]
    );
  });
});

describe("Questions for next call", () => {
  it("asks everything a thin call left open, most decision-changing first", () => {
    const questions = openMpcQuestions(normalizeMpcCandidateProfile({}));
    assert.deepEqual(
      questions.map((q) => q.id),
      [
        "work_model",
        "salary_floor",
        "stages",
        "company_sizes",
        "push",
        "notice",
        "other_processes",
        "relocate",
        "needs_sponsorship",
      ]
    );
    assert.deepEqual(openMpcQuestions(null), []);
  });

  it("asks where they'd move to when they're open to relocating but named nowhere", () => {
    const open = normalizeMpcCandidateProfile({ wants: { relocate: known(true) } });
    const question = openMpcQuestions(open).find((q) => q.id === "locations");
    assert.equal(question?.label, "Where would they move to?");
    assert.equal(question?.kind, "list");
    const named = normalizeMpcCandidateProfile({ wants: { relocate: known(true), locations: known(["Austin, TX"]) } });
    assert.equal(openMpcQuestions(named).some((q) => q.id === "locations"), false);
    const staying = normalizeMpcCandidateProfile({ wants: { relocate: known(false) } });
    assert.equal(openMpcQuestions(staying).some((q) => q.id === "locations"), false);
    const answered = applyMpcAnswer(open, "locations", "Austin, Denver");
    assert.deepEqual(answered.wants.locations.value, ["Austin", "Denver"]);
    assert.equal(openMpcQuestions(answered).some((q) => q.id === "locations"), false);
  });

  it("does not ask what the call already answered", () => {
    const profile = normalizeMpcCandidateProfile({
      wants: {
        work_model: known(["remote"]),
        stages: known(["seed"]),
        company_sizes: known(["51-200"]),
      },
      move: { push: [{ text: "Company is shrinking", evidence: "layoffs", source: "transcript" }] },
      logistics: {
        salary_target: known({ amount: 180000, currency: "USD", period: "year" }),
        notice: known("2 weeks"),
        needs_sponsorship: known(false),
      },
      companies_in_process: [{ company: "Acme", status: "interviewing", evidence: "final round at Acme" }],
    });
    // Remote-only means relocation is moot; a target salary is enough to judge a gap.
    assert.deepEqual(openMpcQuestions(profile), []);
  });

  it("skips why-move when Drawn to is filled even if Leaving because is empty", () => {
    const profile = normalizeMpcCandidateProfile({
      move: {
        pull: [
          {
            text: "Wants early infrastructure-level product impact",
            evidence: "call",
            source: "transcript",
          },
        ],
      },
    });
    assert.ok(!openMpcQuestions(profile).some((q) => q.id === "push"));
  });

  it("only accepts real field ids", () => {
    assert.equal(isMpcFieldId("salary_floor"), true);
    assert.equal(isMpcFieldId("company_sizes"), true);
    assert.equal(isMpcFieldId("toString"), false);
    assert.equal(isMpcFieldId(null), false);
  });
});

describe("applyMpcAnswer", () => {
  const empty = normalizeMpcCandidateProfile({});

  it("turns one-click answers into recruiter-confirmed known facts", () => {
    let profile = applyMpcAnswer(empty, "salary_floor", "$150k");
    assert.deepEqual(profile.logistics.salary_floor.value, { amount: 150000, currency: "USD", period: "year" });
    assert.equal(profile.logistics.salary_floor.source, "recruiter");
    assert.equal(formatMpcMoney(profile.logistics.salary_floor.value), "$150,000");

    profile = applyMpcAnswer(profile, "work_model", ["hybrid", "remote", "bogus"]);
    assert.deepEqual(profile.wants.work_model.value, ["hybrid", "remote"]);

    profile = applyMpcAnswer(profile, "needs_sponsorship", "no");
    assert.equal(profile.logistics.needs_sponsorship.value, false);

    profile = applyMpcAnswer(profile, "other_processes", "none");
    assert.deepEqual(profile.logistics.other_processes.value, []);
    assert.equal(profile.logistics.other_processes.state, "known");

    assert.deepEqual(
      openMpcQuestions(profile).map((q) => q.id),
      ["stages", "company_sizes", "push", "notice", "relocate"]
    );
  });

  it("reads currency and day rates", () => {
    assert.deepEqual(applyMpcAnswer(empty, "salary_floor", "£80k").logistics.salary_floor.value, {
      amount: 80000,
      currency: "GBP",
      period: "year",
    });
    assert.deepEqual(applyMpcAnswer(empty, "salary_floor", "€600 per day").logistics.salary_floor.value, {
      amount: 600,
      currency: "EUR",
      period: "day",
    });
  });

  it("clears back to unknown so a wrong answer can be undone", () => {
    const answered = applyMpcAnswer(empty, "notice", "1 month");
    assert.equal(answered.logistics.notice.value, "1 month");
    const cleared = applyMpcAnswer(answered, "notice", null);
    assert.equal(cleared.logistics.notice.state, "unknown");
  });

  it("edits any fact, not just open questions, and round-trips through the editor's value", () => {
    let profile = applyMpcAnswer(empty, "company_sizes", ["11-50", "51-200", "bogus"]);
    assert.deepEqual(profile.wants.company_sizes.value, ["11-50", "51-200"]);
    assert.equal(profile.wants.company_sizes.source, "recruiter");
    profile = applyMpcAnswer(profile, "level", "staff");
    assert.equal(profile.level.value, "staff");
    profile = applyMpcAnswer(profile, "roles", "Staff Engineer, Platform Lead");
    assert.deepEqual(profile.wants.roles.value, ["Staff Engineer", "Platform Lead"]);
    profile = applyMpcAnswer(profile, "years_experience", "9");
    assert.equal(profile.years_experience.value, 9);
    profile = applyMpcAnswer(profile, "salary_target", "€600 per day");
    assert.deepEqual(mpcFieldInitial(profile, "company_sizes"), ["11-50", "51-200"]);
    assert.equal(mpcFieldInitial(profile, "roles"), "Staff Engineer, Platform Lead");
    // The salary editor holds a plain number; it sends back the stored currency and period with it.
    assert.equal(mpcFieldInitial(profile, "salary_target"), "600");
    assert.equal(formatMpcMoney(profile.logistics.salary_target.value), "€600/day");
    const reparsed = applyMpcAnswer(profile, "salary_target", {
      amount: Number(mpcFieldInitial(profile, "salary_target")),
      currency: "EUR",
      period: "day",
    });
    assert.deepEqual(reparsed.logistics.salary_target.value, profile.logistics.salary_target.value);
    assert.deepEqual(applyMpcAnswer(empty, "salary_floor", "150000").logistics.salary_floor.value, {
      amount: 150000,
      currency: "USD",
      period: "year",
    });
  });

  it("does not mutate the profile it was given", () => {
    applyMpcAnswer(empty, "notice", "1 month");
    assert.equal(empty.logistics.notice.state, "unknown");
  });
});

describe("carryRecruiterFacts", () => {
  it("keeps recruiter answers through a rebuild but takes fresh document facts otherwise", () => {
    const previous = applyMpcAnswer(
      applyMpcAnswer(normalizeMpcCandidateProfile({ logistics: { notice: known("3 months") } }), "salary_floor", "$140k"),
      "push",
      "Wants equity"
    );
    const fresh = normalizeMpcCandidateProfile({
      logistics: {
        notice: known("1 month"),
        salary_floor: known({ amount: 120000, currency: "USD", period: "year" }),
      },
    });
    const merged = carryRecruiterFacts(previous, fresh);
    assert.equal(merged.logistics.salary_floor.value?.amount, 140000);
    assert.equal(merged.logistics.notice.value, "1 month");
    assert.deepEqual(merged.move.push.map((reason) => reason.text), ["Wants equity"]);
    assert.equal(carryRecruiterFacts(null, fresh), fresh);
  });

  it("keeps recruiter corrections to any field, not only question answers", () => {
    const corrected = applyMpcAnswer(
      applyMpcAnswer(normalizeMpcCandidateProfile({ level: known("senior", "resume") }), "level", "staff"),
      "company_sizes",
      ["1-10"]
    );
    const rebuilt = normalizeMpcCandidateProfile({
      level: known("senior", "resume"),
      wants: { company_sizes: known(["201-500"]) },
    });
    const merged = carryRecruiterFacts(corrected, rebuilt);
    assert.equal(merged.level.value, "staff");
    assert.deepEqual(merged.wants.company_sizes.value, ["1-10"]);
  });

  it("keeps the recruiter's match priority through a rebuild", () => {
    const previous = { ...normalizeMpcCandidateProfile({}), match_priority: ["stage", "industry"] };
    const merged = carryRecruiterFacts(previous, normalizeMpcCandidateProfile({ headline: "fresh" }));
    assert.deepEqual(merged.match_priority, ["stage", "industry"]);
    assert.equal(merged.headline, "fresh");
  });
});

describe("mergeBuiltMpcCandidateProfile signal switches", () => {
  const built = normalizeMpcCandidateProfile({ headline: "fresh" });

  it("starts a candidate added through review with every signal on", () => {
    // Regression: Add candidate → review stashed "all on" at the top of profile_json, but the
    // first build only read candidate_profile, so the candidate came out with signals off.
    const held = withMpcReviewPending({ signal_settings: { ...MPC_SIGNAL_SETTINGS_ON } }, new Date());
    assert.equal(built.signal_settings.hiring_managers, false);
    const merged = mergeBuiltMpcCandidateProfile(held, built);
    assert.deepEqual(merged.signal_settings, MPC_SIGNAL_SETTINGS_ON);
    assert.equal(merged.headline, "fresh");
  });

  it("starts a brand-new candidate with every signal on when nothing was stashed", () => {
    assert.deepEqual(mergeBuiltMpcCandidateProfile({}, built).signal_settings, MPC_SIGNAL_SETTINGS_ON);
    assert.deepEqual(mergeBuiltMpcCandidateProfile(null, built).signal_settings, MPC_SIGNAL_SETTINGS_ON);
  });

  it("honours switches set while the candidate was held for review", () => {
    const held = { signal_settings: { ...MPC_SIGNAL_SETTINGS_OFF, funding: true } };
    assert.deepEqual(mergeBuiltMpcCandidateProfile(held, built).signal_settings, {
      ...MPC_SIGNAL_SETTINGS_OFF,
      funding: true,
    });
  });

  it("keeps the recruiter's switches when rebuilding someone already in Candidates", () => {
    const stored = { ...normalizeMpcCandidateProfile({}), signal_settings: { ...MPC_SIGNAL_SETTINGS_OFF } };
    const merged = mergeBuiltMpcCandidateProfile(
      { candidate_profile: stored, signal_settings: { ...MPC_SIGNAL_SETTINGS_ON } },
      built
    );
    assert.deepEqual(merged.signal_settings, MPC_SIGNAL_SETTINGS_OFF);
  });
});

describe("dismissInProcessCompany", () => {
  it("lets the recruiter unblock a company and keeps it unblocked through a rebuild", () => {
    const inPlay = (company: string) => ({ company, status: "pitched", evidence: `${company} came up` });
    const built = normalizeMpcCandidateProfile({ companies_in_process: [inPlay("Anthropic"), inPlay("Open Whisper")] });
    const dismissed = dismissInProcessCompany(built, "anthropic");
    assert.deepEqual(dismissed.companies_in_process.map((row) => row.company), ["Open Whisper"]);

    const rebuilt = normalizeMpcCandidateProfile({ companies_in_process: [inPlay("Anthropic")] });
    assert.deepEqual(carryRecruiterFacts(dismissed, rebuilt).companies_in_process, []);
    const stored = normalizeMpcCandidateProfile(JSON.parse(JSON.stringify(dismissed)));
    assert.deepEqual(stored.dismissed_in_process, ["anthropic"]);
  });
});

describe("filterMpcCandidates", () => {
  const row = (
    name: string,
    profile: unknown,
    roleFamilies: RoleFamily[] = [],
    matching_status: "active" | "paused" | "none" = "none"
  ) => ({
    full_name: name,
    title: "",
    location_text: "",
    matching_status,
    facets: mpcCandidateFacets(profile ? normalizeMpcCandidateProfile(profile) : null, roleFamilies),
  });
  const rows = [
    row("Backend Ben", { level: known("senior", "resume"), location: known("Chicago, IL", "resume") }, ["software_backend"], "active"),
    row("Generalist Gia", { level: known("staff", "resume"), location: known("New York, NY", "resume") }, ["software_general"]),
    row("Tara Lin", { level: known("senior", "resume"), location: known("chicago, il", "resume") }, ["technical_program_mgmt"], "paused"),
    row("Ari Cole", { level: known("senior", "resume"), logistics: { notice: known("2 weeks") } }, ["sales_ae"], "active"),
  ];
  const names = (filtered: typeof rows) => filtered.map((r) => r.full_name);

  it("finds all senior software engineers: a desk covers every family on it", () => {
    const filters = { ...EMPTY_MPC_CANDIDATE_FILTERS, role: "desk:software_eng", level: "senior" as const };
    assert.deepEqual(names(filterMpcCandidates(rows, filters)), ["Backend Ben"]);
    assert.deepEqual(names(filterMpcCandidates(rows, { ...EMPTY_MPC_CANDIDATE_FILTERS, role: "desk:software_eng" })), [
      "Backend Ben",
      "Generalist Gia",
    ]);
  });

  it("finds TPMs by family and by search", () => {
    assert.deepEqual(
      names(filterMpcCandidates(rows, { ...EMPTY_MPC_CANDIDATE_FILTERS, role: "family:technical_program_mgmt" })),
      ["Tara Lin"]
    );
    assert.deepEqual(names(filterMpcCandidates(rows, { ...EMPTY_MPC_CANDIDATE_FILTERS, query: "program" })), ["Tara Lin"]);
    assert.deepEqual(names(filterMpcCandidates(rows, { ...EMPTY_MPC_CANDIDATE_FILTERS, query: "TPM" })), ["Tara Lin"]);
  });

  it("filters location case-insensitively and status by matching or open questions", () => {
    assert.deepEqual(names(filterMpcCandidates(rows, { ...EMPTY_MPC_CANDIDATE_FILTERS, location: "Chicago, IL" })), [
      "Backend Ben",
      "Tara Lin",
    ]);
    assert.deepEqual(names(filterMpcCandidates(rows, { ...EMPTY_MPC_CANDIDATE_FILTERS, status: "active" })), [
      "Backend Ben",
      "Ari Cole",
    ]);
    assert.equal(filterMpcCandidates(rows, { ...EMPTY_MPC_CANDIDATE_FILTERS, status: "needs_info" }).length, 4);
  });

  it("filters candidates due a check-in and those not looking", () => {
    const withStatus = [
      { ...rows[0], status: "active", freshness: { stale: true } },
      { ...rows[1], status: "active", freshness: { stale: false } },
      { ...rows[3], status: "off_market", freshness: { stale: false } },
    ];
    assert.deepEqual(
      names(filterMpcCandidates(withStatus, { ...EMPTY_MPC_CANDIDATE_FILTERS, status: "needs_check_in" })),
      ["Backend Ben"]
    );
    assert.deepEqual(
      names(filterMpcCandidates(withStatus, { ...EMPTY_MPC_CANDIDATE_FILTERS, status: "not_looking" })),
      ["Ari Cole"]
    );
    assert.deepEqual(
      names(filterMpcCandidates(withStatus, { ...EMPTY_MPC_CANDIDATE_FILTERS, status: "active" })),
      ["Backend Ben"]
    );
  });

  it("counts how many filters are on, not the search query", () => {
    assert.equal(mpcActiveFilterCount(EMPTY_MPC_CANDIDATE_FILTERS), 0);
    assert.equal(mpcActiveFilterCount({ ...EMPTY_MPC_CANDIDATE_FILTERS, query: "sam", stage: "seed", work_model: "remote" }), 2);
  });

  it("filters by stage, industry, size and work model", () => {
    const withWants = [
      row("Seed Sam", {
        wants: { stages: known(["seed"]), industries: known(["SaaS"]), company_sizes: known(["51-200"]), work_model: known(["remote"]) },
      }),
      row("Public Pat", {
        wants: { stages: known(["public"]), industries: known(["Fintech"]), company_sizes: known(["10001+"]), work_model: known(["hybrid"]) },
      }),
    ];
    assert.deepEqual(
      names(filterMpcCandidates(withWants, { ...EMPTY_MPC_CANDIDATE_FILTERS, stage: "seed" })),
      ["Seed Sam"]
    );
    assert.deepEqual(names(filterMpcCandidates(withWants, { ...EMPTY_MPC_CANDIDATE_FILTERS, industry: "SaaS" })), ["Seed Sam"]);
    assert.deepEqual(
      names(filterMpcCandidates(withWants, { ...EMPTY_MPC_CANDIDATE_FILTERS, company_size: "10001+" })),
      ["Public Pat"]
    );
    assert.deepEqual(
      names(filterMpcCandidates(withWants, { ...EMPTY_MPC_CANDIDATE_FILTERS, work_model: "hybrid" })),
      ["Public Pat"]
    );
  });

  it("only offers roles and locations that candidates actually have", () => {
    assert.deepEqual(
      mpcRoleFilterOptions(rows).map((option) => option.value),
      [
        "",
        "desk:software_eng",
        "family:software_general",
        "family:software_backend",
        "desk:product_design",
        "family:technical_program_mgmt",
        "desk:sales",
        "family:sales_ae",
      ]
    );
    assert.deepEqual(
      mpcLocationFilterOptions(rows).map((option) => option.value),
      ["", "Chicago, IL", "New York, NY"]
    );
  });
});

describe("formatExperienceDates", () => {
  it("shows resume months as Mon YYYY and keeps free-form dates", () => {
    const row = normalizeMpcCandidateProfile({
      experience: [
        { title: "SDE", company: "AWS", start: "2023-07", end: "2024-11" },
        { title: "Engineer", company: "Dandy", start: "2024-12", current: true },
        { title: "Intern", company: "Acme", start: "2019", end: "2020" },
      ],
    }).experience;
    assert.deepEqual(row.map(formatExperienceDates), ["Jul 2023 – Nov 2024", "Dec 2024 – Present", "2019 – 2020"]);
  });
});

describe("experienceSummary", () => {
  const row = (overrides: Record<string, unknown>) =>
    normalizeMpcCandidateProfile({ experience: [{ title: "Head of Marketing", company: "Sonic Labs", ...overrides }] })
      .experience[0]!;

  it("says what the company was like and what they did, in plain words", () => {
    assert.equal(
      experienceSummary(row({ industry: "Blockchain / Web3", scope: "player_coach", build_phase: "scale" })),
      "A blockchain / Web3 company. Managed people while doing the work themselves. Joined while it was scaling."
    );
    assert.equal(
      experienceSummary(row({ stage: { value: "public", state: "known", evidence: "Samsung", source: "resume" }, industry: "Consumer electronics", company_size: "10001+" })),
      "A public consumer electronics company with 10001+ employees."
    );
    assert.equal(
      experienceSummary(row({ stage: { value: "series_a", state: "known", evidence: "Series A", source: "resume" }, industry: "AI dev tools", team_size: 6, founding: true })),
      "A Series A AI dev tools company. On the founding team. Led a team of 6."
    );
    assert.equal(
      experienceSummary(row({ industry: "AdTech / data" })),
      "An AdTech / data company."
    );
    assert.equal(experienceSummary(row({})), "");
  });
});


describe("review step answers saved together (Start matching)", () => {
  const edits = [
    { field_id: "work_model", answer: ["remote", "hybrid"] },
    { field_id: "salary_floor", answer: { amount: 150000, currency: "USD", period: "year" } },
    { field_id: "salary_target", answer: { amount: 180000, currency: "USD", period: "year" } },
    { field_id: "notice", answer: "2 weeks" },
    { field_id: "needs_sponsorship", answer: "no" },
  ];

  it("keeps every edit, and they survive being stored and read back", () => {
    const answers = readMpcAnswers(edits);
    assert.ok(answers);
    const saved = applyMpcAnswers(normalizeMpcCandidateProfile({}), answers);
    const stored = readStoredMpcCandidateProfile(JSON.parse(JSON.stringify({ candidate_profile: saved })));
    assert.ok(stored);
    assert.deepEqual(stored.wants.work_model.value, ["remote", "hybrid"]);
    assert.equal(stored.logistics.salary_floor.value?.amount, 150000);
    assert.equal(stored.logistics.salary_target.value?.amount, 180000);
    assert.equal(stored.logistics.notice.value, "2 weeks");
    assert.equal(stored.logistics.needs_sponsorship.value, false);
    for (const fact of [stored.wants.work_model, stored.logistics.notice, stored.logistics.needs_sponsorship]) {
      assert.equal(fact.source, "recruiter");
    }
    const open = openMpcQuestions(stored).map((question) => question.id);
    for (const id of ["work_model", "salary_floor", "notice", "needs_sponsorship"]) assert.ok(!open.includes(id as never));
  });

  it("rejects the whole list when a field is unknown or it isn't a list", () => {
    assert.equal(readMpcAnswers([...edits, { field_id: "not_a_field", answer: "x" }]), null);
    assert.equal(readMpcAnswers({ field_id: "notice", answer: "2 weeks" }), null);
    assert.deepEqual(readMpcAnswers([]), []);
  });
});

describe("facts the model sends in other shapes are kept, not dropped (captured from real answers)", () => {
  const said = (value: unknown, extra: Record<string, unknown> = {}) => ({
    value,
    state: "known",
    evidence: "quote",
    source: "transcript",
    ...extra,
  });

  it("salary as a plain number with currency and period beside it", () => {
    const profile = normalizeMpcCandidateProfile({
      logistics: {
        salary_floor: said(300000, { currency: "USD", period: "year" }),
        salary_target: said(110000, { currency: "GBP", period: "year" }),
      },
    });
    assert.deepEqual(profile.logistics.salary_floor.value, { amount: 300000, currency: "USD", period: "year" });
    assert.deepEqual(profile.logistics.salary_target.value, { amount: 110000, currency: "GBP", period: "year" });
  });

  it("salary as text, and the shape the prompt asks for", () => {
    const profile = normalizeMpcCandidateProfile({
      logistics: {
        salary_floor: said("£650/day"),
        salary_target: said({ amount: 180000, currency: "USD", period: "year" }),
      },
    });
    assert.deepEqual(profile.logistics.salary_floor.value, { amount: 650, currency: "GBP", period: "day" });
    assert.deepEqual(profile.logistics.salary_target.value, { amount: 180000, currency: "USD", period: "year" });
  });

  it("a salary with no quote is still a guess, and nothing is invented from an empty value", () => {
    const profile = normalizeMpcCandidateProfile({
      logistics: { salary_floor: said(300000, { evidence: "" }), salary_target: said(null) },
    });
    assert.equal(profile.logistics.salary_floor.state, "unknown");
    assert.equal(profile.logistics.salary_target.state, "unknown");
  });

  it("Series C, D and later count as Series C+", () => {
    const profile = normalizeMpcCandidateProfile({
      wants: { stages: said(["series_b", "series_c"]) },
      experience: [{ title: "VP", company: "Acme", stage: said("Series D") }],
    });
    assert.deepEqual(profile.wants.stages.value, ["series_b", "series_c_plus"]);
    assert.equal(profile.experience[0]!.stage.value, "series_c_plus");
    const bad = normalizeMpcCandidateProfile({ wants: { stages: said(["series_b", "series_x_foo"]) } });
    assert.deepEqual(bad.wants.stages.value, ["series_b"]);
  });

  it("company size given as a headcount range becomes the bands it covers", () => {
    const profile = normalizeMpcCandidateProfile({
      wants: { company_sizes: said(["50-500"]) },
      experience: [{ title: "VP", company: "Acme", company_size: "101-200" }],
    });
    assert.deepEqual(profile.wants.company_sizes.value, ["51-200", "201-500"]);
    assert.equal(profile.experience[0]!.company_size, "51-200");
    const mixed = normalizeMpcCandidateProfile({ wants: { company_sizes: said(["11-50", "51-200", "201-1000"]) } });
    assert.deepEqual(mixed.wants.company_sizes.value, ["11-50", "51-200", "201-500", "501-1000"]);
  });

  it("reads headcount ranges in the forms people say them", () => {
    assert.deepEqual(mpcCompanySizeBands(["50 to 500"]), ["51-200", "201-500"]);
    // Touching a band at one headcount (1,000 or 10,000) doesn't count as covering it.
    assert.deepEqual(mpcCompanySizeBands(["1,000–5,000 employees"]), ["1001-5000"]);
    assert.deepEqual(mpcCompanySizeBands(["10k+"]), ["10001+"]);
    assert.deepEqual(mpcCompanySizeBands(["under 200"]), ["1-10", "11-50", "51-200"]);
    assert.deepEqual(mpcCompanySizeBands(["over 1000"]), ["1001-5000", "5001-10000", "10001+"]);
    assert.deepEqual(mpcCompanySizeBands(["120"]), ["51-200"]);
    assert.deepEqual(mpcCompanySizeBands(["small", ""]), []);
  });

  it("other processes given as company records, or as None", () => {
    const records = normalizeMpcCandidateProfile({
      logistics: {
        other_processes: said([
          { company: "Snowpeak Data", stage: "final rounds" },
          { company: "Ledgerline", stage: "first call" },
        ]),
      },
    });
    assert.deepEqual(records.logistics.other_processes.value, ["Snowpeak Data", "Ledgerline"]);
    const none = normalizeMpcCandidateProfile({ logistics: { other_processes: said("None") } });
    assert.deepEqual(none.logistics.other_processes.value, []);
    assert.equal(none.logistics.other_processes.state, "known");
  });

  it("work-history highlights given as objects", () => {
    const profile = normalizeMpcCandidateProfile({
      experience: [
        {
          title: "Staff Engineer",
          company: "Coinbridge",
          highlights: [
            { description: "Led team of 4 on payments infrastructure.", metric: "4", evidence: "Led a team of 4" },
            { text: "Cut p99 latency 40%", value: "40%" },
            "Rebuilt card authorisation in Go",
            { metric: "only a number" },
          ],
        },
      ],
    });
    assert.deepEqual(profile.experience[0]!.highlights, [
      "Led team of 4 on payments infrastructure.",
      "Cut p99 latency 40%",
      "Rebuilt card authorisation in Go",
    ]);
  });

  it("profiles saved earlier still read the same", () => {
    const saved = normalizeMpcCandidateProfile({
      wants: { stages: said(["series_b"]), company_sizes: said(["51-200"]) },
      logistics: { salary_floor: said({ amount: 150000, currency: "USD", period: "year" }), other_processes: said(["Wise"]) },
      experience: [{ title: "VP", company: "Acme", company_size: "51-200", highlights: ["Grew pipeline 3x"] }],
    });
    const again = readStoredMpcCandidateProfile(JSON.parse(JSON.stringify({ candidate_profile: saved })));
    assert.deepEqual(again, saved);
  });
});
