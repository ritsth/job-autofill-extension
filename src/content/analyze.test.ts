import { describe, it, expect } from 'vitest';
import { buildJobEligibilityPrompt } from '../lib/ai/prompts';
import { MAX_TEXT } from '../lib/savedJobs';
import {
  AI_SCAN_BUDGET,
  addBadgeDismissListener,
  analyze,
  badgeSignature,
  clampAxis,
  focusEligibilityText,
  isBadgeDismissKey,
  nearestCorner,
  shouldDismissBadge,
} from './sponsorship';

describe('focusEligibilityText — what the AI actually reads on long postings', () => {
  // Filler sized so a few sentences already blow a small test budget; the real
  // budget is 12,000 chars, which is impractical to build by hand in a test.
  const filler = (n: number) => `Filler sentence number ${n} about the team and the office.`;

  it('passes a short posting through, minus the screening questions', () => {
    // Under budget there is no selection to do — the only transform is the
    // question strip the rules pass also uses.
    const out = focusEligibilityText(
      'We build developer tools. Are you authorized to work without sponsorship?',
    );
    expect(out).toContain('We build developer tools.');
    expect(out.toLowerCase()).not.toContain('are you authorized');
  });

  it('leads with the cue sentence and one sentence of context each side', () => {
    // The whole point of the function: on an oversized posting the eligibility
    // wording must survive the cut, and a flat first-N-chars slice would drop it
    // because it sits after the filler.
    const text = [
      filler(1),
      filler(2),
      filler(3),
      'Context immediately before.',
      'We do not provide visa sponsorship for this role.',
      'Context immediately after.',
      filler(4),
    ].join(' ');
    const budget = 160;

    const out = focusEligibilityText(text, budget);
    const head = out.slice(0, budget);
    expect(head).toContain('We do not provide visa sponsorship for this role.');
    expect(head).toContain('Context immediately before.');
    expect(head).toContain('Context immediately after.');
    // The kept window must lead, ahead of the filler that preceded it on the page.
    expect(out.indexOf('We do not provide visa sponsorship')).toBeLessThan(
      out.indexOf('Filler sentence number 1'),
    );
  });

  it('never returns more than the budget, including after the backfill', () => {
    // Two-stage path: the kept window is shorter than the budget, so the rest of
    // the posting is appended — the append must not push the result over.
    const text = [
      'Sponsorship is available.',
      ...Array.from({ length: 40 }, (_, i) => filler(i)),
    ].join(' ');
    for (const budget of [40, 200, 1_000]) {
      expect(focusEligibilityText(text, budget).length).toBeLessThanOrEqual(budget);
    }
  });

  it('handles a cue in the first or last sentence without an off-by-one', () => {
    // keep.add(i - 1) at i === 0 adds -1, and keep.add(i + 1) at the end adds an
    // index past the array: both must be harmless no-ops, not a wrapped or
    // wrongly kept sentence.
    const first = [
      'Visa sponsorship is available.',
      ...Array.from({ length: 20 }, (_, i) => filler(i)),
    ].join(' ');
    const firstOut = focusEligibilityText(first, 120);
    expect(firstOut.startsWith('Visa sponsorship is available.')).toBe(true);
    expect(firstOut.length).toBeLessThanOrEqual(120);

    const last = [
      ...Array.from({ length: 20 }, (_, i) => filler(i)),
      'Applicants must hold an active security clearance.',
    ].join(' ');
    const lastOut = focusEligibilityText(last, 160);
    expect(lastOut.slice(0, 160)).toContain('Applicants must hold an active security clearance.');
    expect(lastOut.length).toBeLessThanOrEqual(160);
  });

  it('degrades to plain ordered truncation when the posting has no cue', () => {
    // No cue means nothing is kept, so the result is the ordinary posting in its
    // original order — the same thing a naive cut would produce.
    const text = Array.from({ length: 30 }, (_, i) => filler(i)).join(' ');
    const out = focusEligibilityText(text, 100);
    expect(out.length).toBeLessThanOrEqual(100);
    expect(out.trimStart().startsWith('Filler sentence number 0')).toBe(true);
  });

  it('matches the cue case-insensitively', () => {
    // ELIGIBILITY_CUE carries the `i` flag; postings shout these words in
    // headings, so dropping the flag would silently stop focusing them.
    for (const cue of ['VISA status is discussed below.', 'A SECRET clearance is required.']) {
      const text = [
        ...Array.from({ length: 20 }, (_, i) => filler(i)),
        cue,
        ...Array.from({ length: 20 }, (_, i) => filler(100 + i)),
      ].join(' ');
      expect(focusEligibilityText(text, 300).slice(0, 300)).toContain(cue);
    }
  });
});

describe('badgeSignature — what forces a badge rebuild', () => {
  // Two postings that analyse identically. Very common: any two postings with no
  // eligibility wording both come back "unknown/rules", so the analysis alone
  // cannot distinguish them.
  const same = analyze('We are seeking a new grad to join the team.');
  const acme = { company: 'Acme Corp', role: 'Software Engineer' };

  it('changes when the posting company/role changes', () => {
    // The bug: the generator forms are seeded once at build time, so if the
    // signature ignores company/role, switching jobs in a split view keeps the
    // previous posting's values in the cover-letter form.
    expect(badgeSignature(same, acme, true, true)).not.toBe(
      badgeSignature(same, { company: 'Saroot Labs', role: 'Software Engineer' }, true, true),
    );
    expect(badgeSignature(same, acme, true, true)).not.toBe(
      badgeSignature(same, { company: 'Acme Corp', role: 'Data Analyst' }, true, true),
    );
  });

  it('is stable for the same posting and settings', () => {
    // Guards the perf win: mutation-happy pages must not rebuild every debounce.
    expect(badgeSignature(same, acme, true, true)).toBe(badgeSignature(same, acme, true, true));
  });

  it('still changes when the verdict or generator toggles change', () => {
    const restricted = analyze('Must be a U.S. citizen. No visa sponsorship.');
    expect(badgeSignature(same, acme, true, true)).not.toBe(
      badgeSignature(restricted, acme, true, true),
    );
    expect(badgeSignature(same, acme, true, true)).not.toBe(
      badgeSignature(same, acme, false, true),
    );
    expect(badgeSignature(same, acme, true, true)).not.toBe(
      badgeSignature(same, acme, true, false),
    );
  });

  it('does not collide when a delimiter character sits in scraped company/role text', () => {
    // Regression guard: company/role come from unsanitized DOM text, so a plain
    // join('|') let company "A|B" + role "C" collide with company "A" + role
    // "B|C" — two different postings would be treated as the same one and the
    // rebuild (with it, the generator forms) would be skipped.
    expect(badgeSignature(same, { company: 'A|B', role: 'C' }, true, true)).not.toBe(
      badgeSignature(same, { company: 'A', role: 'B|C' }, true, true),
    );
  });
});

describe('nearestCorner — badge drag snapping', () => {
  it('maps each viewport quadrant to its corner', () => {
    expect(nearestCorner(10, 10, 1000, 800)).toBe('tl');
    expect(nearestCorner(990, 10, 1000, 800)).toBe('tr');
    expect(nearestCorner(10, 790, 1000, 800)).toBe('bl');
    expect(nearestCorner(990, 790, 1000, 800)).toBe('br');
  });

  it('breaks exact-center ties toward the bottom-right', () => {
    // Center is not < half, so ties resolve to bottom/right — deterministic,
    // and matches the badge's historical right-side home.
    expect(nearestCorner(500, 400, 1000, 800)).toBe('br');
  });
});

describe('clampAxis — keep the dragged badge on-screen', () => {
  it('leaves an in-range position unchanged', () => {
    expect(clampAxis(100, 200, 1000)).toBe(100);
  });

  it('clamps a negative position to the near edge', () => {
    expect(clampAxis(-50, 200, 1000)).toBe(0);
  });

  it('clamps past the far edge to viewport - len', () => {
    // 200-wide badge in a 1000 viewport can sit at most at 800.
    expect(clampAxis(950, 200, 1000)).toBe(800);
    expect(clampAxis(800, 200, 1000)).toBe(800);
  });

  it('pins to 0 when the badge is larger than the viewport', () => {
    // viewport - len is negative; the badge pins to the top/left edge instead
    // of being pushed off-screen by a negative upper bound.
    expect(clampAxis(100, 1200, 1000)).toBe(0);
    expect(clampAxis(-100, 1200, 1000)).toBe(0);
  });
});

describe('eligibility badge keyboard dismissal', () => {
  it('dismisses only for Escape', () => {
    expect(isBadgeDismissKey({ key: 'Escape' })).toBe(true);
    expect(isBadgeDismissKey({ key: 'Enter' })).toBe(false);
    expect(isBadgeDismissKey({ key: 'Esc' })).toBe(false);
  });

  it('dismisses only while the badge is mounted', () => {
    expect(shouldDismissBadge({ key: 'Escape' }, true)).toBe(true);
    expect(shouldDismissBadge({ key: 'Escape' }, false)).toBe(false);
    expect(shouldDismissBadge({ key: 'Enter' }, true)).toBe(false);
  });

  it('registers and cleans up unconsumed Escape dismissal', () => {
    const target = new EventTarget();
    let mounted = true;
    let dismissals = 0;
    const cleanup = addBadgeDismissListener(
      target,
      () => mounted,
      () => {
        dismissals += 1;
        mounted = false;
      },
    );

    const escape = Object.assign(new Event('keydown', { cancelable: true }), {
      key: 'Escape',
    });
    target.dispatchEvent(escape);

    expect(dismissals).toBe(1);
    expect(escape.defaultPrevented).toBe(false);

    cleanup();
    mounted = true;
    const afterTeardown = Object.assign(new Event('keydown', { cancelable: true }), {
      key: 'Escape',
    });
    target.dispatchEvent(afterTeardown);
    expect(dismissals).toBe(1);
    expect(afterTeardown.defaultPrevented).toBe(false);
  });
});

describe('analyze — eligibility verdict', () => {
  it('flags a hard citizenship requirement as NO', () => {
    const a = analyze('Applicants must be a U.S. citizen to be considered for this role.');
    expect(a.verdict).toBe('no');
    expect(a.restrictions).toContain('U.S. citizenship required');
  });

  it('flags an explicit no-sponsorship statement as NO', () => {
    const a = analyze('We are unable to provide visa sponsorship for this position.');
    expect(a.verdict).toBe('no');
    expect(a.restrictions).toContain('No visa sponsorship');
  });

  it('flags "do not provide/offer VISA sponsorship" as NO', () => {
    // Regression guard. The "do/does not … sponsor" rule allowed only an
    // immediate verb ("do not provide sponsorship"), so the far more common
    // wording with a qualifier in between — "do not provide VISA sponsorship" —
    // matched nothing and the badge reported "no eligibility info detected".
    for (const text of [
      'We do not provide visa sponsorship.',
      'We do not offer visa sponsorship at this time.',
      'We do not offer employer sponsorship.',
      'We do not support visa sponsorship.',
      'This company does not provide visa sponsorship.',
      'We are not currently offering visa sponsorship.',
      // Every enumerated qualifier and verb form gets its own case so a typo'd
      // alternative in the regex fails here instead of shipping silently.
      'We are not supporting H-1B sponsorship.',
      'We do not support work sponsorship.',
      'We do not provide immigration sponsorship.',
      "This company doesn't provide visa sponsorship.",
      "We don't offer visa sponsorship.",
    ]) {
      const a = analyze(text);
      expect(a.verdict, text).toBe('no');
      expect(a.restrictions, text).toContain('No visa sponsorship');
    }
  });

  it('keeps the sponsorship negation narrow enough to skip "do not hesitate"', () => {
    // The rule enumerates verbs/qualifiers instead of using a wildcard gap
    // precisely so an unrelated "do not" near the word "sponsor" is not a NO.
    const a = analyze('Please do not hesitate to contact us about our sponsor program.');
    expect(a.verdict).not.toBe('no');
  });

  it('marks an employer that will sponsor as YES', () => {
    const a = analyze('We will sponsor visas for the right candidate.');
    expect(a.verdict).toBe('yes');
    expect(a.positives.length).toBeGreaterThan(0);
  });

  // A company sponsors conferences, bootcamps and football teams as well as
  // visas, and a careers page says all of it in the same first person. Reading
  // the bare verb as an immigration offer turned every perk into a green YES —
  // the costly direction, since the applicant then invests in a job that will
  // screen them out for the reason the badge said not to worry about (#368).
  describe('the verb "sponsor" alone is not a sponsorship offer', () => {
    it('does not read a non-visa sponsorship as YES', () => {
      for (const text of [
        'We sponsor conferences and meetups for our engineers.',
        'We sponsor the local football team.',
        'We are happy to sponsor conference attendance.',
        'We will sponsor your continuing education.',
        'We do sponsor a coding bootcamp for career changers.',
        'We are willing to sponsor employee volunteering days.',
        'We are open to sponsor a hackathon this year.',
        'We sponsor charity events in our community.',
      ]) {
        const a = analyze(text);
        expect(a.verdict, text).not.toBe('yes');
        expect(a.positives, text).toEqual([]);
      }
    });

    it('does not match a non-visa word that merely starts like one', () => {
      // "optional" must not satisfy the OPT branch, "international conferences"
      // must not satisfy the international-candidates one.
      for (const text of [
        'We sponsor optional training for new hires.',
        'We sponsor international conferences each year.',
        // A word boundary sits between "opt" and the hyphen, so `opt\b` alone
        // would match this (raised in review of #368).
        'We sponsor opt-in wellness programs.',
      ]) {
        expect(analyze(text).verdict, text).not.toBe('yes');
      }
    });

    it('does not let another sponsored object smuggle in an audience noun', () => {
      // "candidates"/"applicants" only count as the DIRECT object of the verb.
      // Allowed anywhere in a window, a company sponsoring something else FOR
      // candidates reads as a visa offer (raised in review of #368).
      for (const text of [
        'We sponsor hackathons for qualified candidates.',
        'We sponsor conference travel for our applicants.',
      ]) {
        const a = analyze(text);
        expect(a.verdict, text).not.toBe('yes');
        expect(a.positives, text).toEqual([]);
      }
    });

    it('still reads a genuine sponsorship offer as YES', () => {
      // The fix must not be "require the noun" — these are all verb phrasings
      // that genuinely mean immigration.
      for (const text of [
        'We will sponsor visas for the right candidate.',
        'We are happy to sponsor H-1B visas for this role.',
        'We can sponsor work visas.',
        'We are able to sponsor candidates who need work authorization.',
        'We sponsor employment-based green cards.',
        'We are willing to sponsor the right candidate.',
        'We will sponsor qualified applicants.',
        'We are open to sponsor international candidates.',
        'We sponsor permanent residency applications.',
        'We can sponsor OPT students.',
        'We sponsor an applicant who requires a visa.',
      ]) {
        const a = analyze(text);
        expect(a.verdict, text).toBe('yes');
        expect(a.positives.length, text).toBeGreaterThan(0);
      }
    });
  });

  it('treats a citizenship preference as a caution, not a hard NO', () => {
    const a = analyze('U.S. citizenship preferred but not required.');
    expect(a.verdict).toBe('caution');
  });

  it('treats a work-authorization requirement as a caution, not a hard NO', () => {
    // Someone on F-1/OPT is already authorized, so this mainly rules out people
    // needing sponsorship from scratch — a MAYBE, not a NO.
    for (const text of [
      'US work authorization required',
      'U.S. work authorization required',
      'Work authorization is required for this role.',
      'Must be authorized to work in the United States.',
    ]) {
      const a = analyze(text);
      expect(a.verdict, text).toBe('caution');
      expect(a.cautions, text).toContain('U.S. work authorization required');
    }
  });

  it('marks an explicit OPT/CPT welcome as YES', () => {
    for (const text of ['Open to candidates with OPT/CPT', 'We welcome OPT and CPT candidates']) {
      const a = analyze(text);
      expect(a.verdict, text).toBe('yes');
      expect(a.positives, text).toContain('Open to OPT/CPT');
    }
  });

  it('does not read a REFUSED OPT/CPT as friendly', () => {
    // The affirmative cue has to lead and "not" is excluded, so a refusal can't
    // masquerade as a positive.
    expect(analyze('We do not accept OPT/CPT').verdict).not.toBe('yes');
    expect(analyze('This role is not open to candidates with OPT/CPT').verdict).not.toBe('yes');
  });

  it('lets an explicit positive outrank the work-authorization boilerplate', () => {
    // A caution normally beats a positive. "Work authorization required" is
    // boilerplate on a huge share of US postings, so on its own it would drag
    // genuinely sponsor-friendly postings down to MAYBE.
    const optCpt = analyze('US work authorization required. Open to candidates with OPT/CPT.');
    expect(optCpt.verdict).toBe('yes');
    expect(optCpt.cautions).not.toContain('U.S. work authorization required');

    expect(analyze('US work authorization required. Sponsorship is available.').verdict).toBe('yes');
  });

  it('still lets a hard restriction outrank both', () => {
    expect(analyze('Must be a U.S. citizen. US work authorization required.').verdict).toBe('no');
    expect(
      analyze('We are unable to provide visa sponsorship. US work authorization required.').verdict,
    ).toBe('no');
  });

  it('returns unknown when no eligibility signal is present', () => {
    const a = analyze('We are a small team building developer tools in San Francisco.');
    expect(a.verdict).toBe('unknown');
  });

  it('does not flip to NO on a screening QUESTION about sponsorship', () => {
    // Screening questions describe the FORM, not the employer's stance — they must
    // be stripped before matching so they do not produce a false NO.
    const a = analyze('Are you authorized to work without sponsorship?');
    expect(a.verdict).not.toBe('no');
  });

  it('does not flag the export-control citizenship SCREENING QUESTION as NO', () => {
    // Imperative form prompt (no "?", not "are you…") that mentions "export
    // control" — carried by nearly every US application. It must be stripped so
    // it doesn't trip the ITAR rule into a false NO.
    const a = analyze(
      'Solely for the purpose of determining if an export control license is needed, ' +
        'please indicate "Yes" if you are currently a citizen of any of the following ' +
        'countries: Iran, Syria, N. Korea, Cuba, Ukraine, People’s Republic of China, ' +
        'Hong Kong (China), Macau (China) or Russia.',
    );
    expect(a.verdict).not.toBe('no');
    expect(a.restrictions).not.toContain('ITAR / export-controlled');
  });

  it('still flags a GENUINE export-control restriction in the posting prose as NO', () => {
    // Regression guard: only the form's screening question is dropped — a real
    // employer-stated ITAR restriction must still be a hard NO.
    const a = analyze('This position is subject to ITAR; only U.S. persons are eligible.');
    expect(a.verdict).toBe('no');
    expect(a.restrictions).toContain('ITAR / export-controlled');
  });

  it('flags a citizenship + clearance qualification bullet as NO', () => {
    // Real-world DoD-contractor phrasing (iCIMS posting). The rules must catch
    // this whenever the scan can read it — the historical miss on iCIMS was the
    // posting living in an iframe the scan never saw, not a rules gap.
    const a = analyze(
      'Must be a U.S. citizen, eligible for U.S. Department of Defense (DoD) SECRET security clearance*',
    );
    expect(a.verdict).toBe('no');
    expect(a.restrictions).toContain('U.S. citizenship required');
  });
});

describe('analyze — experience extraction', () => {
  it('pulls a required years-of-experience figure', () => {
    const a = analyze('We require a minimum of 5 years of experience in backend engineering.');
    expect(a.experience.required).toBe('5+ yrs');
  });

  it('reads spelled-out numbers', () => {
    const a = analyze('At least three years of professional experience is required.');
    expect(a.experience.required).toBe('3+ yrs');
  });

  it('leaves experience null when the posting states none', () => {
    const a = analyze('A fun role for anyone excited about the mission.');
    expect(a.experience.required).toBeNull();
  });

  // The badge exists to help someone decide whether a posting is worth
  // applying to. Reporting a requirement the employer never stated pushes in
  // the one direction that costs them the job, and it is invisible: the number
  // looks plausible and the question that produced it lives in the application
  // form, not the posting body (#366).
  describe('application screening questions are not requirements', () => {
    it('ignores a years-of-experience question the form asks', () => {
      const a = analyze(
        [
          'Data Analyst at Acme. Join our team.',
          'Do you have at least 3 years of experience? *',
        ].join('\n'),
      );

      expect(a.experience.required).toBeNull();
    });

    it('ignores a "how many years" question', () => {
      const a = analyze(
        [
          'Software Engineer at Acme. We build great products.',
          'Application Questions',
          'How many years of experience do you have with React? *',
        ].join('\n'),
      );

      expect(a.experience.required).toBeNull();
    });

    it('still reads a real requirement stated alongside a screening question', () => {
      // The fix must not be "strip everything" — the employer's own requirement
      // has to survive next to the form's question.
      const a = analyze(
        [
          'Senior Engineer at Acme. Requirements: 5+ years of experience with Go.',
          'Do you have at least 2 years of experience? *',
        ].join('\n'),
      );

      expect(a.experience.required).toBe('5+ yrs');
    });

    it('does not let a labelled field swallow the line beneath it', () => {
      // Regression from the first cut of this fix: stripping questions joined
      // the surviving segments with spaces, collapsing the newline that bounds
      // a labelled value. "Required years of experience: TBD" then ran on into
      // the next line and reported its number as the requirement.
      const a = analyze('Required years of experience: TBD\n5 years preferred');

      expect(a.experience.required).toBeNull();
      expect(a.experience.preferred).toBe('5+ yrs');
    });

    it('still reads a labelled experience field, which is not a question', () => {
      // Workday-style label/value pairs must survive stripQuestions — they are
      // neither interrogative nor an imperative form prompt.
      const a = analyze('Required Years of Experience: 3-5\nDo you have a degree? *');

      expect(a.experience.required).toBe('3–5 yrs');
    });
  });

  // In "2.5 years" the prose matcher's leading (?<!\d) guard passes on the "5"
  // (the character before it is a "."), so the badge reported the digit after
  // the decimal point as the whole requirement — "0.5 years" read as "5+ yrs",
  // ten times too high (#431).
  describe('a decimal year count is not a whole number (#431)', () => {
    it('does not read the digit after a decimal point as the requirement', () => {
      for (const text of [
        '1.5 years of experience required.',
        '2.5+ years of experience required.',
        'Requires 10.5 years of experience.',
        '0.5 years of experience required.',
      ]) {
        const a = analyze(text);
        // Truncation is the labelled field's existing behavior, so it is the
        // consistent answer here too — but never the decimal's trailing digit.
        expect(a.experience.required, text).toBeNull();
      }
    });

    it('still reads whole numbers next to decimal mentions of other things', () => {
      // A decimal that is not a duration must not break the real figure.
      const a = analyze('Experience with Python 3.10 for 4 years is required.');
      expect(a.experience.required).toBe('4+ yrs');
    });
  });

  // "N years of experience" in an About-us paragraph is the company's, not a
  // requirement on the applicant (#432).
  describe('a company boast is not a requirement (#432)', () => {
    it('ignores a year count the company claims for itself', () => {
      for (const text of [
        'Our founders have over 15 years of experience in logistics.',
        'With 20 years of experience, we help brands grow.',
        'With over 15 years of experience, we help brands grow.',
        'With more than 12 years of experience, our team delivers.',
        'Our software engineering team has over 15 years of experience.',
        'Our full-stack engineers bring 9 years of experience in fintech.',
        'Founded in 2010, our team has 14 years of experience in retail.',
        '• Our team has 15 years of experience.',
        'About us\n- Our founders have 12 years of experience in logistics.',
        'With over 10 years of experience, our design and research team ships fast.',
        'Our team brings 12 years of experience building payment systems.',
        'Trusted by clients with 10 years of experience in the market.',
        'We have 10 years of experience helping retailers grow.',
        'Our company has 25 years of experience in logistics.',
      ]) {
        expect(analyze(text).experience.required, text).toBeNull();
      }
    });

    it('still reads requirements written in the company voice', () => {
      for (const [text, want] of [
        ["We're looking for someone with 5 years of experience.", '5+ yrs'],
        ['Our ideal candidate has 3+ years of experience.', '3+ yrs'],
        ['Join our team if you have 4 years of experience in QA.', '4+ yrs'],
        ['You bring 6 years of experience in product design.', '6+ yrs'],
        ['The successful candidate will have 8 years of experience.', '8+ yrs'],
        ['7+ years of experience in sales.', '7+ yrs'],
        ['Minimum 5 years of professional experience required.', '5+ yrs'],
        ['With 5 years of experience, our ideal candidate will lead the engineering team.', '5+ yrs'],
        ['Join our software engineering team if you have 4 years of experience.', '4+ yrs'],
        ['Candidates for our software engineering team have 4 years of experience.', '4+ yrs'],
        ['Applicants joining our team have 3 years of experience in QA.', '3+ yrs'],
      ] as const) {
        expect(analyze(text).experience.required, text).toBe(want);
      }
    });

    it('skips the boast but keeps the real requirement in the same posting', () => {
      const a = analyze(
        'Our team brings 12 years of experience building payment systems. You bring 6 years of experience in product design.',
      );
      expect(a.experience.required).toBe('6+ yrs');
    });
  });

  // The prose matcher ended on `years?`, so a posting that wrote the unit as
  // `yrs` or `yr` produced no badge figure. The labelled-field path already
  // accepted the abbreviation, and the badge itself prints `N+ yrs` (#434).
  describe('an abbreviated year unit still counts (#434)', () => {
    it('reads yrs and yr in the same places as years', () => {
      for (const [text, want] of [
        ['3+ yrs experience required.', '3+ yrs'],
        ['Minimum 5 yrs of experience.', '5+ yrs'],
        ['3-5 yrs experience required.', '3–5 yrs'],
        ['2 yr experience required.', '2+ yrs'],
        ['5 yr experience in backend systems.', '5+ yrs'],
        ['5+ Yrs experience required.', '5+ yrs'],
        ['3+ years experience required.', '3+ yrs'],
      ] as const) {
        expect(analyze(text).experience.required, text).toBe(want);
      }
      expect(analyze('8 yrs preferred.').experience.preferred).toBe('8+ yrs');
    });

    it('does not treat a company boast written with yrs as a requirement', () => {
      expect(analyze('Our founders have over 15 yrs of experience in logistics.').experience.required).toBeNull();
    });

    it('still ignores a decimal count', () => {
      expect(analyze('1.5 yrs of experience required.').experience.required).toBeNull();
    });
  });

  // Formal postings often repeat a duration in parentheses ("Five (5) years",
  // "5 (five) years"). After number-word normalization that leaves "5 (5) years",
  // blocking the matcher unless the repeated parenthetical numeral is collapsed (#435).
  describe('a repeated parenthetical numeral does not block the match (#435)', () => {
    it('reads durations repeated in parentheses while keeping controls unchanged', () => {
      for (const [text, want] of [
        ['Five (5) years of experience required.', '5+ yrs'],
        ['Ten (10)+ years of experience required.', '10+ yrs'],
        ['Minimum of three (3) years of experience.', '3+ yrs'],
        ['At least two (2) years of relevant experience.', '2+ yrs'],
        ['5 (five) years of experience required.', '5+ yrs'],
        ['Three (3) to five (5) years of experience required.', '3–5 yrs'],
        // Space runs around optional plus and range tokens still match cleanly.
        ['Ten (10)  +   years of experience required.', '10+ yrs'],
        ['Three (3)   to   five (5)   years of experience required.', '3–5 yrs'],
        ['Three (3)+  -  five (5)+  years of experience required.', '3–5 yrs'],
        // Controls: plain spelled-out and numeric forms stay unchanged.
        ['Five years of experience required.', '5+ yrs'],
        ['5 years of experience required.', '5+ yrs'],
      ] as const) {
        expect(analyze(text).experience.required, text).toBe(want);
      }

      expect(analyze('Five (5) years of experience preferred.').experience).toEqual({
        required: null,
        preferred: '5+ yrs',
      });
      expect(analyze('Required Years of Experience: three (3) to five (5)').experience).toEqual({
        required: '3–5 yrs',
        preferred: null,
      });
    });

    it('does not collapse non-duration numerals or shorten unrelated matching windows', () => {
      // Eligibility window regression: collapsing "two (2)" in "two (2) letters"
      // would pull "required" inside the 40-char citizenship restriction window.
      const citizenship = analyze(
        'U.S. citizenship preferred, two (2) letters of recommendation required.',
      );
      expect(citizenship.verdict).toBe('caution');
      expect(citizenship.restrictions).toEqual([]);
      expect(citizenship.cautions).toContain('U.S. citizenship preferred');

      // Experience cue window regression: collapsing "two (2)" in "two (2) references"
      // would pull "5 years" inside the 20-char "minimum" lookahead window.
      expect(
        analyze('Minimum of two (2) references; 5 years of experience preferred.').experience,
      ).toEqual({
        required: null,
        preferred: '5+ yrs',
      });
      expect(
        analyze('Minimum of two (2) references; five (5) years of experience preferred.').experience,
      ).toEqual({
        required: null,
        preferred: '5+ yrs',
      });

      // Labelled 40-char capture regression: labeledExperience must read the
      // unshortened lowercase text so collapsing "5 (5)" cannot pull a later
      // "not required" clause into the 40-char capture and turn it into "None".
      expect(
        analyze('Required years of experience: 5 (5) years of Python, degree not required.')
          .experience,
      ).toEqual({
        required: '5+ yrs',
        preferred: null,
      });
      expect(
        analyze('Preferred years of experience: 5 (5) years of Python, degree not required.')
          .experience.preferred,
      ).toBe('5+ yrs');
    });

    it('handles long space runs after repeated numerals without catastrophic backtracking', () => {
      const spaces = ' '.repeat(20_000);
      for (const text of [
        `Five (5)${spaces}x`,
        `Five (5)${spaces}+${spaces}x`,
        `Five (5) to ten (10)${spaces}x`,
        `Five (5)${spaces}to ten (10)${spaces}x`,
      ]) {
        expect(analyze(text).experience.required, text.slice(0, 24)).toBeNull();
      }
    });

    it('leaves different, lone, decimal, or cross-line parenthetical numbers alone', () => {
      for (const text of [
        'Python 3 (3.10) years of experience required.',
        'Five (6) years of experience required.',
        '15 (5) years of experience required.',
        '1.5 (5) years of experience required.',
        '(5) years of experience required.',
      ]) {
        expect(analyze(text).experience.required, text).toBeNull();
      }

      expect(
        analyze('Experience with Python 3 (3.10) and 4 years of experience required.').experience
          .required,
      ).toBe('4+ yrs');

      // Horizontal whitespace only: a parenthetical number on the next line must
      // not be collapsed onto the previous line's count.
      expect(analyze('Required years of experience: 5\n(5) years preferred.').experience).toEqual({
        required: '5+ yrs',
        preferred: null,
      });
    });
  });

  // "8 years of experience preferred" used to miss the preference cue (the
  // findNear window is only 12 chars after the unit, and " of experience "
  // is 15), then the generic "N years of experience" matcher claimed it as
  // required (#469).
  describe('a preference after "of experience" is not required (#469)', () => {
    it('puts the figure in preferred, not required', () => {
      for (const [text, want] of [
        ['8 years of experience preferred.', '8+ yrs'],
        ['5 years of experience is a plus.', '5+ yrs'],
        ['5 years of experience would be nice.', '5+ yrs'],
        ['3+ years of relevant experience preferred.', '3+ yrs'],
        ['3+ years of professional experience is a plus.', '3+ yrs'],
        ['Looking for someone with 8 years of experience preferred for this team.', '8+ yrs'],
        ['8 years  of  experience   preferred.', '8+ yrs'],
      ] as const) {
        const a = analyze(text);
        expect(a.experience.preferred, text).toBe(want);
        expect(a.experience.required, text).toBeNull();
      }
    });

    it('keeps short preferred forms and real requirements as they are today', () => {
      expect(analyze('8 years preferred.').experience).toEqual({
        required: null,
        preferred: '8+ yrs',
      });
      expect(analyze('Experience: 5 years preferred').experience).toEqual({
        required: null,
        preferred: '5+ yrs',
      });
      expect(analyze('5 years of experience required.').experience).toEqual({
        required: '5+ yrs',
        preferred: null,
      });
      expect(analyze('8 years preferred, 5 years required.').experience).toEqual({
        required: '5+ yrs',
        preferred: '8+ yrs',
      });
    });

    it('does not bind an unrelated preferred subject near the experience phrase', () => {
      for (const text of [
        '5 years of experience. Python preferred.',
        '5 years of experience, Python preferred.',
        '5 years of experience\nAWS preferred.',
        '5 years of experience\r\nAWS preferred.',
        '5 years of experience (AWS preferred).',
      ]) {
        expect(analyze(text).experience, text).toEqual({
          required: '5+ yrs',
          preferred: null,
        });
      }
    });

    it('keeps separate experience figures in their own roles', () => {
      // First "years of experience" is the requirement; the comma-separated
      // second figure is preferred. labelledExperience must not swallow the
      // later count as the required field's value.
      expect(analyze('5 years of experience, 8 years of experience preferred.').experience).toEqual({
        required: '5+ yrs',
        preferred: '8+ yrs',
      });
    });

    it('still reads ATS labelled ranges after a degree clause', () => {
      // Explicit field labels keep comma tails like "Bachelor's degree, 3-5 years".
      expect(analyze("Required Years of Experience: Bachelor's degree, 3-5 years.").experience).toEqual({
        required: '3–5 yrs',
        preferred: null,
      });
      expect(analyze("Preferred Years of Experience: Bachelor's degree, 3-5 years.").experience).toEqual({
        required: '3–5 yrs',
        preferred: '3–5 yrs',
      });
    });

    it('keeps the earliest forward preference when short and attached forms mix', () => {
      // Short-form first must not lose to a later attached phrase.
      expect(
        analyze('8 years preferred, 5 years required. 3 years of relevant experience preferred.')
          .experience,
      ).toEqual({
        required: '5+ yrs',
        preferred: '8+ yrs',
      });
      // Attached first must not lose to a later short form.
      expect(
        analyze('3 years of relevant experience preferred. 8 years preferred, 5 years required.')
          .experience,
      ).toEqual({
        required: '5+ yrs',
        preferred: '3+ yrs',
      });
    });
  });
});

describe('the AI eligibility budget survives the downstream prompt cut', () => {
  // focusEligibilityText spends real effort choosing WHICH text fits in
  // AI_SCAN_BUDGET, and buildJobEligibilityPrompt then slices the same text to
  // MAX_TEXT. If AI_SCAN_BUDGET ever exceeds MAX_TEXT, that second cut throws
  // away part of the curated selection — and the loss is invisible at the edit
  // site, because both constants look correct in their own file.
  it('keeps AI_SCAN_BUDGET equal to the prompt builder cap', () => {
    expect(AI_SCAN_BUDGET).toBe(MAX_TEXT);
  });

  it('reaches the eligibility prompt whole, with nothing trimmed twice', () => {
    // End to end over the real call path's two caps: text selected at budget
    // must appear in the built prompt unshortened.
    const posting =
      'We sponsor H-1B visas for this role. '.repeat(50) +
      'Filler about the team and the office. '.repeat(Math.ceil(AI_SCAN_BUDGET / 20));
    const focused = focusEligibilityText(posting);

    expect(focused.length).toBe(AI_SCAN_BUDGET);
    expect(buildJobEligibilityPrompt(focused).prompt).toContain(focused);
  });
});

describe('restriction keywords need a requirement cue, not just a mention (#370)', () => {
  it('does not say NO when the restriction vocabulary is only the product domain', () => {
    for (const text of [
      'We are building public trust in artificial intelligence.',
      'Our mission is to restore public trust in institutions.',
      'Public trust must be earned every day.',
      'Five years of experience required; our secret sauce is the team.',
      'Join the team building secret clearance workflow software.',
      'You will build export control compliance tooling for our customers.',
      'We help exporters navigate ITAR and EAR regulations for their clients.',
      'Our platform serves U.S. persons and small businesses.',
      'We build software that automates export control screening for U.S. persons and foreign nationals alike.',
      'Under ITAR and EAR, our customers face complex rules; we make it simple.',
    ]) {
      const a = analyze(text);
      expect(a.restrictions, text).toEqual([]);
      expect(a.verdict, text).not.toBe('no');
    }
  });

  it('still says NO for genuinely stated restrictions', () => {
    for (const [text, label] of [
      ['TS/SCI with polygraph required.', 'Security clearance'],
      ['Active Secret clearance.', 'Security clearance'],
      ['Must be able to obtain a Public Trust clearance.', 'Security clearance'],
      ['Public Trust position; background investigation required.', 'Security clearance'],
      ['This position is subject to ITAR.', 'ITAR / export-controlled'],
      ['Subject to U.S. export control regulations.', 'ITAR / export-controlled'],
      ['This role requires access to export-controlled technology.', 'ITAR / export-controlled'],
      ['This position is open to U.S. persons only.', 'U.S. person (export control)'],
      ['Applicants must be U.S. persons under ITAR.', 'U.S. person (export control)'],
      ['Clearance: Secret.', 'Security clearance'],
      // Both read as NO before #370; the narrowed rules must not lose them.
      // The full regulation name pushes "ITAR" past a short cue window, and the
      // periods in "U.S." used to end the sentence window mid-phrase.
      ['This position requires access to information subject to the International Traffic in Arms Regulations (ITAR).', 'ITAR / export-controlled'],
      ['Only U.S. citizens or permanent residents (U.S. persons) will be considered.', 'U.S. person (export control)'],
      ['Applicants must be a U.S. citizen or U.S. person.', 'U.S. person (export control)'],
    ] as const) {
      const a = analyze(text);
      expect(a.restrictions, text).toContain(label);
      expect(a.verdict, text).toBe('no');
    }
  });
});

describe('a clearance stated as a preference is a caution, not NO (#373)', () => {
  it('demotes a named level or "active" clearance to MAYBE when the clause only prefers it', () => {
    for (const text of [
      'Top Secret clearance preferred.',
      'TS/SCI clearance is a plus.',
      'An active TS/SCI is nice to have.',
      'Active security clearance preferred.',
      'Secret clearance preferred but not required.',
      'Clearance is not required, but a Top Secret clearance is a plus.',
      'A Top Secret clearance, while not required, is a plus.',
      // Waived AND preferred: still a preference. No "clearance" word here, so
      // the caution can only come from the demoted level match.
      'An active TS/SCI, while not required, is nice to have.',
      'Preferred: Active Secret clearance.',
      "You don't need to hold a Secret clearance, but it's a plus.",
      // "but" ends the clause, so the unrelated "required" can't claim the TS/SCI.
      'Python is required, but an active TS/SCI is a plus.',
      // A requirement cue must not reach across a semicolon to a clearance the
      // next clause only prefers.
      'Must hold a degree; Secret clearance preferred.',
      'Requires a bachelor degree; Top Secret clearance preferred.',
    ]) {
      const a = analyze(text);
      expect(a.verdict, text).toBe('caution');
      expect(a.restrictions, text).toEqual([]);
      expect(a.cautions, text).toContain('Clearance preferred');
    }
  });

  it('does not read a waived clearance as a requirement', () => {
    for (const text of [
      'This role does not require a security clearance.',
      'This role does not require a Secret clearance.',
      // Bare levels match on their own, so the clause has to waive them.
      'This role does not require a Top Secret clearance.',
      'This role does not require a TS/SCI.',
      'No security clearance is required.',
      'A TS/SCI is not necessary for this role.',
      "You don't need a Top Secret clearance to apply.",
    ]) {
      expect(analyze(text).restrictions, text).toEqual([]);
    }
  });

  it('stays NO when the clearance itself is required, even beside a preference', () => {
    for (const text of [
      'TS/SCI required.',
      'Active Secret clearance.',
      // One posting can require one level and prefer a higher one.
      'Secret required; TS/SCI a plus.',
      'Secret clearance required; TS/SCI clearance is a plus.',
      // A requirement word in the same clause outranks the preference word.
      'Must hold an active TS/SCI clearance, polygraph preferred.',
      'Active TS/SCI required, polygraph preferred.',
      // The period in "U.S." must not split "Must" off from the clearance.
      'Must be a U.S. citizen with an active Secret clearance, TS/SCI preferred.',
      // A preference in the NEXT sentence says nothing about this one.
      'Candidates must have a Top Secret clearance. Experience with AWS is a plus.',
      'Top Secret clearance with SCI eligibility. Python experience preferred.',
      // Negating "hold" is a requirement stated in the negative, not a waiver.
      'Applicants who do not hold an active TS/SCI will not be considered.',
      // The waiver is about the degree, in its own clause.
      'A degree is not required, but an active TS/SCI clearance is.',
    ]) {
      const a = analyze(text);
      expect(a.verdict, text).toBe('no');
      expect(a.restrictions, text).toContain('Security clearance');
    }
  });
});

describe('a citizenship preference is not turned into a requirement by the next clause (#377)', () => {
  it('reads the preference as MAYBE when a later, unrelated clause says must / required', () => {
    for (const text of [
      'U.S. citizenship preferred; must have 5 years of Python.',
      'U.S. citizenship preferred; a degree is required.',
      // ", and" joins a separate requirement onto the list.
      'U.S. citizenship is a plus, and you must be comfortable on call.',
      'U.S. citizenship preferred, but a degree is required.',
    ]) {
      const a = analyze(text);
      expect(a.verdict, text).toBe('caution');
      expect(a.restrictions, text).toEqual([]);
      expect(a.cautions, text).toContain('U.S. citizenship preferred');
    }
  });

  it('still says NO when the citizenship clause itself is the requirement', () => {
    for (const text of [
      'U.S. citizenship is required for this role.',
      'US citizenship needed.',
      'U.S. citizenship required; Python preferred.',
      'U.S. citizenship is required, and a Secret clearance is a plus.',
      'Due to contract requirements, U.S. citizenship is required.',
      // ", and" with nothing stated before it shares the later predicate:
      // the "required" governs the citizenship too.
      "U.S. citizenship, and a valid driver's license, required.",
      'U.S. citizenship, and an active clearance, required.',
    ]) {
      const a = analyze(text);
      expect(a.verdict, text).toBe('no');
      expect(a.restrictions, text).toContain('U.S. citizenship required');
    }
  });

  it('keeps a clearance requirement intact across the new ", and" boundary', () => {
    expect(analyze('Must hold an active TS/SCI clearance, and polygraph preferred.').verdict).toBe('no');
    expect(analyze('Must have, and maintain, a TS/SCI clearance.').verdict).toBe('no');
    expect(analyze('Secret clearance preferred, and must relocate.').verdict).toBe('caution');
    // A completed requirement on the left: the TS/SCI after ", and" is its own item.
    expect(analyze('A degree is required, and an active TS/SCI is nice to have.').verdict).toBe('caution');
  });
});

describe('plural "U.S. citizens" restriction phrasings (#383)', () => {
  it('says NO for the ways a posting actually limits applicants to citizens', () => {
    for (const text of [
      'U.S. citizens only.',
      'Open only to U.S. citizens.',
      'This position is open to U.S. citizens.',
      'Only U.S. citizens will be considered.',
      'Only US citizens may apply.',
      'U.S. citizens are required for this contract.',
      'U.S. citizens and permanent residents only.',
      'This role is limited to United States citizens.',
      'Restricted to U.S. citizens due to contract requirements.',
      'Clearance: Secret; U.S. citizens only',
      // "any" here is not the start of an inclusive list.
      'Only U.S. citizens may apply for any role on this contract.',
    ]) {
      const a = analyze(text);
      expect(a.verdict, text).toBe('no');
      expect(a.restrictions, text).toContain('U.S. citizenship required');
    }
  });

  it('does not read the noun in product copy or inclusive lists as a restriction', () => {
    for (const text of [
      'Our app helps U.S. citizens who need to file taxes.',
      'We serve U.S. citizens abroad who must renew passports.',
      // "not only … but also" welcomes more people, not fewer.
      'We welcome not only U.S. citizens but also international candidates.',
      // An "open to" list that goes on to include sponsorship is inclusive.
      'This role is open to U.S. citizens, permanent residents, and visa holders.',
      'Open to U.S. citizens and candidates requiring sponsorship.',
      // The inclusive-list guard covers the "only" forms too, both word orders.
      'Only U.S. citizens and visa holders may apply.',
      'U.S. citizens or visa holders only.',
      'Only U.S. citizens and H-1B holders will be considered.',
      // The "and … only" list holds immigration statuses, not audiences.
      'Built for U.S. citizens and veterans only, our nonprofit app is free.',
      'U.S. citizens are not required to have a passport for this trip.',
      // "only" as an adverb, not the end of a restriction.
      'Many U.S. citizens only learn about benefits too late.',
      'U.S. citizens only need a valid ID to enter.',
    ]) {
      const a = analyze(text);
      expect(a.restrictions, text).toEqual([]);
      expect(a.verdict, text).not.toBe('no');
    }
  });
});

describe('permanent-resident rules: plurals, per clause, and a preference caution (#385)', () => {
  it('says NO for plural permanent-resident restrictions', () => {
    for (const text of [
      'Green card holders required.',
      'Permanent residents only.',
      'Green card holders only.',
      'Lawful permanent residents are required for this role.',
      'Only permanent residents will be considered.',
      'Open only to green card holders.',
      'Permanent residents and U.S. citizens only.',
      'Must be a permanent resident.',
      // Singular noun used attributively: no singular-rule cue follows it.
      'Only permanent resident applicants will be considered.',
      'Open to green card holder applicants.',
      // A NEGATED mention excludes — it is not an inclusive list.
      'Only permanent residents can apply, no visa holders.',
    ]) {
      const a = analyze(text);
      expect(a.verdict, text).toBe('no');
      expect(a.restrictions, text).toContain('Permanent resident required');
    }
  });

  it('keeps a preference caution from reaching across a semicolon', () => {
    const a = analyze('Green card holders required; Python a plus.');
    expect(a.restrictions).toContain('Permanent resident required');
    // "a plus" is about Python, in the next clause.
    expect(a.cautions).not.toContain('Permanent resident preferred');
  });

  it('reads a permanent-resident preference as MAYBE, even with a later requirement', () => {
    for (const text of [
      'Permanent resident preferred; must have a degree.',
      'Green card holder a plus; Python required.',
      'Permanent residents preferred.',
      'Permanent resident preferred but not required.',
      'Preference for permanent residents.',
      'Preferred: green card.',
    ]) {
      const a = analyze(text);
      expect(a.verdict, text).toBe('caution');
      expect(a.restrictions, text).toEqual([]);
      expect(a.cautions, text).toContain('Permanent resident preferred');
    }
  });

  it('does not read product copy or inclusive lists as a restriction', () => {
    for (const text of [
      'We help permanent residents apply for citizenship.',
      // No "but" to split the clause — the singular rule's own guard must hold.
      'Permanent resident status is not required.',
      'Permanent residents are required to carry their green card at all times.',
      'Our app reminds green card holders who must renew their cards.',
      'Many permanent residents only learn about naturalization later.',
      'Open to permanent residents and visa holders.',
      'We welcome not only green card holders but also international candidates.',
      // The same "required TO" guard fixes the citizens form from #384.
      'U.S. citizens are required to file taxes on worldwide income.',
      // A negated "limited to" REMOVES the restriction (both groups).
      'This role is not limited to permanent residents.',
      "This role isn't limited to green card holders.",
      'This role is not restricted to U.S. citizens.',
    ]) {
      const a = analyze(text);
      expect(a.restrictions, text).toEqual([]);
      expect(a.verdict, text).not.toBe('no');
    }
  });
});

describe('"green card sponsorship" is not a permanent-resident preference (#386 review)', () => {
  it('does not add the caution when the green card is something the employer offers', () => {
    const a = analyze('Green card sponsorship is a plus for us to offer.');
    expect(a.cautions).not.toContain('Permanent resident preferred');
  });

  it('keeps the citizenship restriction when the clause also says "no visa holders"', () => {
    const a = analyze('Only U.S. citizens may apply, no visa holders.');
    expect(a.verdict).toBe('no');
    expect(a.restrictions).toContain('U.S. citizenship required');
  });
});

describe('singular permanent-resident rule vs product copy (#387)', () => {
  it('does not read sentences ABOUT green card holders as a limit on applicants', () => {
    for (const text of [
      'A green card holder is required to carry proof of status at all times.',
      'Every permanent resident must file taxes on worldwide income.',
      'Our app tells each green card holder when they must renew.',
      'We help a permanent resident only when they need it most.',
      'Boundless helps every green card holder who must apply for citizenship.',
      'Every lawful permanent resident is required to carry their card.',
    ]) {
      const a = analyze(text);
      expect(a.restrictions, text).toEqual([]);
      expect(a.verdict, text).not.toBe('no');
    }
  });

  it('still says NO for singular restrictions, through whichever rule owns the shape', () => {
    for (const text of [
      'Green card holder required.',
      // Words between the noun and the cue: only the narrowed rule reaches these.
      'Permanent resident status is required.',
      'Lawful permanent resident status is mandatory for this role.',
      'Permanent resident or U.S. citizen required.',
      // "must be" / "only": owned by the other rules, which the narrowing relies on.
      'Candidate must be a permanent resident.',
      'Green card holder only.',
      // "only" ending the phrase, after a singular list the builder can't take.
      'Permanent resident or citizen only.',
      'Green card holder status only.',
      'Permanent resident status is a must.',
    ]) {
      const a = analyze(text);
      expect(a.verdict, text).toBe('no');
      expect(a.restrictions, text).toContain('Permanent resident required');
    }
  });
});

describe('status nouns: "permanent residency" and bare "green card" (#395)', () => {
  it('says NO when the posting requires the status rather than naming the person', () => {
    for (const text of [
      'Permanent residency required.',
      'U.S. permanent residency is required for this position.',
      'Requires permanent resident status.',
      'This role requires U.S. permanent residency.',
      'Applicants must have permanent residency.',
      'Must hold U.S. permanent residency.',
      'Green card required.',
      'A valid green card is required.',
      'The position requires a green card.',
    ]) {
      const a = analyze(text);
      expect(a.verdict, text).toBe('no');
      expect(a.restrictions, text).toContain('Permanent resident required');
    }
  });

  it('does not read immigration product copy as a restriction', () => {
    for (const text of [
      'We help clients apply for permanent residency.',
      'Our platform guides families through the permanent residency process.',
      // Verb-first only with the ROLE as subject, never "X requires a green card".
      'Applying for citizenship requires a green card.',
      'Naturalization requires five years of permanent residency.',
      'A green card is required to re-enter the country after travel.',
      'Our lawyers handle green card petitions; filing fees are required.',
      // Waived, not required — negation further back than a bare "not ".
      'This role requires no green card.',
      'Permanent residency is not required.',
      'Permanent residency is no longer required.',
      "Permanent residency isn't required.",
      "A green card won't be required.",
      'Permanent residency will not be required.',
      'Green card never required.',
      'Permanent resident status is no longer required.',
    ]) {
      const a = analyze(text);
      expect(a.restrictions, text).toEqual([]);
      expect(a.verdict, text).not.toBe('no');
    }
  });

  it('keeps "green card sponsorship" a positive, not a requirement', () => {
    for (const text of [
      'Green card sponsorship is available for this role.',
    ]) {
      const a = analyze(text);
      expect(a.restrictions, text).toEqual([]);
      expect(a.verdict, text).toBe('yes');
    }
  });

  it('does not read "requires green card SPONSORSHIP" as requiring a green card', () => {
    // The employer needs to sponsor: the opposite of a permanent-resident limit.
    // One case per rule, each with its cue inside that rule's window.
    for (const text of [
      'Green card sponsorship is required for this hire.',
      'The position will require green card sponsorship for the right candidate.',
    ]) {
      expect(analyze(text).restrictions, text).not.toContain('Permanent resident required');
    }
  });
});

describe('a waived restriction is not the restriction (#397)', () => {
  it('reads every common way of dropping a requirement as no restriction', () => {
    for (const text of [
      // citizenship — the rule's own cue, and the plural shape
      'U.S. citizenship is no longer required.',
      "U.S. citizenship isn't required for this role.",
      "U.S. citizenship won't be required.",
      'U.S. citizenship will not be required.',
      'U.S. citizenship has never been required for this team.',
      'U.S. citizens are no longer required.',
      // clearance — the rule's own cue, the level form, and the clause check
      'A security clearance is no longer required.',
      'Secret clearance is no longer mandatory.',
      "Top Secret isn't required.",
    ]) {
      const a = analyze(text);
      expect(a.restrictions, text).toEqual([]);
      expect(a.verdict, text).not.toBe('no');
    }
  });

  it('keeps a stated preference when the requirement is waived', () => {
    for (const text of [
      // "but" ends the clause, so the waiver sits in its own clause.
      "Clearance preferred, but it's no longer required.",
      // Same clause: the waived "required" must not count as a requirement
      // outranking the preference (REQUIREMENT_CUE). No word "clearance", so
      // the caution can only come from the clause check, not the CAUTIONS rule.
      'TS/SCI preferred, though no longer required.',
    ]) {
      expect(analyze(text).verdict, text).toBe('caution');
    }
  });

  it('still says NO when the negation in the sentence governs something else', () => {
    for (const text of [
      'U.S. citizenship required; no exceptions.',
      'Must not require sponsorship; U.S. citizenship required.',
      'U.S. citizenship is required and cannot be waived.',
      'If you are not a U.S. citizen, you need not apply.',
      'Secret clearance is mandatory, not optional.',
      // A waiver removes only its own requirement, not another one in the
      // same clause.
      'Active Secret clearance required, though a polygraph is no longer required.',
      'Security clearance is required, though Top Secret is no longer required.',
      'Security clearance is required, though Top Secret is not required.',
    ]) {
      expect(analyze(text).verdict, text).toBe('no');
    }
  });

  it('still waives when the only "required" in the clause is the waiver\'s own', () => {
    for (const text of ['No security clearance is required.', "Top Secret isn't required."]) {
      expect(analyze(text).restrictions, text).toEqual([]);
    }
  });
});

describe('a spaced dash separates list items like a semicolon (#409)', () => {
  it('keeps a preference a preference when the next item after a dash says must/required', () => {
    for (const text of [
      'U.S. citizenship preferred – must have 5 years of Python.',
      'U.S. citizenship preferred — must have 5 years of Python.',
      'U.S. citizenship preferred - must have 5 years of Python.',
      'Secret clearance preferred – Python required.',
    ]) {
      const a = analyze(text);
      expect(a.verdict, text).toBe('caution');
      expect(a.restrictions, text).toEqual([]);
    }
  });

  it('does not split hyphenated words', () => {
    expect(analyze('U.S. citizenship required for full-time roles.').verdict).toBe('no');
    expect(analyze('U.S. citizenship preferred for this full-time role.').verdict).toBe('caution');
  });

  it('still says NO for a requirement followed by another item', () => {
    for (const text of [
      'U.S. citizenship required – no exceptions.',
      'Active TS/SCI required – polygraph preferred.',
    ]) {
      expect(analyze(text).verdict, text).toBe('no');
    }
  });

  it("doesn't attach a preference to the item before the separator", () => {
    // The CAUTIONS scan the whole posting, so their windows stop at the
    // separator too — semicolon included, which leaked before #409 as well.
    for (const [text, label] of [
      ['U.S. citizenship required – Python preferred.', 'U.S. citizenship preferred'],
      ['U.S. citizenship required; Python preferred.', 'U.S. citizenship preferred'],
      ['Security clearance required – AWS a plus.', 'Clearance preferred'],
      // "but" bringing in a new subject ends the window too (#410 review).
      ['U.S. citizenship not required but Python preferred.', 'U.S. citizenship preferred'],
    ] as const) {
      expect(analyze(text).cautions, text).not.toContain(label);
    }
  });

  it('lets a preference cross "but" when what follows refers back to the same thing', () => {
    for (const [text, label] of [
      ['U.S. citizenship preferred but not required.', 'U.S. citizenship preferred'],
      ['Preferred but not required: U.S. citizenship.', 'U.S. citizenship preferred'],
      ["You don’t need a security clearance, but it’s a plus.", 'Clearance preferred'],
      ['A clearance is not required, but that is preferred.', 'Clearance preferred'],
    ] as const) {
      expect(analyze(text).cautions, text).toContain(label);
    }
  });
});

describe('a labelled experience field reads a year COUNT, not any digits nearby', () => {
  it('ignores years and dates that page text puts after the label', () => {
    // Handshake shows these beside every posting; "2027" used to read as "20–27 yrs".
    for (const text of [
      'Years of experience\nSummer 2027 Internships',
      'Experience required\nClass of 2027',
      'Years of experience: 2025-2026 academic year',
      'Required years of experience\nApply by November 16, 2026',
      'Years of experience: posted 5 days ago',
      // A count of something else, even when it opens the value (#420 review).
      'Years of experience: 5 days ago',
      'Years of experience: 6 months',
      'Years of experience: 10 openings',
      // A range whose end fails the cap is rejected whole, not read as "3+".
      'Years of experience: 3-25',
      // Company-age copy: without digit boundaries "25 years" reads as "5+ yrs".
      'Years of experience\nOver 25 years serving our clients',
    ]) {
      expect(analyze(text).experience.required, text).toBeNull();
    }
  });

  it('still reads genuine labelled values', () => {
    for (const [text, want] of [
      ['Years of experience\n3-5', '3–5 yrs'],
      ['Years of experience\n3 – 5', '3–5 yrs'],
      ['Required Years of Experience: 2', '2+ yrs'],
      ['Years of experience: 10+', '10+ yrs'],
      ['Minimum experience: 1 to 3 years', '1–3 yrs'],
      ['Minimum experience: at least 2 years', '2+ yrs'],
      // No "years" after the number: only the "at least" lead-in reads it.
      ['Years of experience: at least 2', '2+ yrs'],
      ['Years of experience: candidates with 4 years', '4+ yrs'],
      ['Years of experience: 3 or more', '3+ yrs'],
      ['Years of experience: 2 (preferred 4)', '2+ yrs'],
      ['Required Years of Experience: None required', 'None'],
    ] as const) {
      expect(analyze(text).experience.required, text).toBe(want);
    }
  });
});
