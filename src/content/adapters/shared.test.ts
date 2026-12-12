import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  applyStandardFills,
  findOpenQuestions,
  isComboboxLike,
  looksLikeQuestion,
  matchesStateField,
  needsReplaceConfirm,
  normalize,
  RULES,
} from './shared';
import { DEFAULT_PROFILE, type Profile } from '../../lib/profile';

describe('state matching through the fill and question paths', () => {
  class FakeInput {
    readonly id = '';
    readonly type = 'text';
    readonly disabled = false;
    readonly readOnly = false;
    readonly offsetParent = {};
    readonly parentElement = null;
    private currentValue = '';

    constructor(readonly label: string, readonly attributes: Record<string, string>) {}
    get value(): string { return this.currentValue; }
    set value(value: string) { this.currentValue = value; }
    getAttribute(name: string): string | null { return this.attributes[name] ?? null; }
    getAttributeNames(): string[] { return Object.keys(this.attributes); }
    getClientRects(): unknown[] { return [{}]; }
    matches(): boolean { return false; }
    getRootNode(): object { return {}; }
    closest(selector: string): { textContent: string } | null {
      return selector === 'label' ? { textContent: this.label } : null;
    }
    dispatchEvent(): boolean { return true; }
  }

  const profile: Profile = {
    ...DEFAULT_PROFILE,
    personal: {
      ...DEFAULT_PROFILE.personal,
      firstName: 'Ada', lastName: 'Lovelace', city: 'Columbus', state: 'Ohio',
      email: 'ada@example.test', phone: '555-0100', linkedin: 'linkedin.example/ada',
    },
    workHistory: [{ company: 'Acme', title: 'Engineer', startDate: '', endDate: '', description: '' }],
    preferences: { ...DEFAULT_PROFILE.preferences, salaryExpectation: '100000' },
  };

  function rootFor(
    label: string,
    attributes: Record<string, string>,
    referencedLabels: Record<string, string> = {},
  ) {
    vi.stubGlobal('HTMLInputElement', FakeInput);
    vi.stubGlobal('HTMLTextAreaElement', class FakeTextarea {});
    vi.stubGlobal('ShadowRoot', class FakeShadowRoot {});
    vi.stubGlobal('document', {
      getElementById: (id: string) => referencedLabels[id] ? { textContent: referencedLabels[id] } : null,
      querySelector: () => null,
    });
    const input = new FakeInput(label, attributes);
    const root = { querySelectorAll: () => [input] } as unknown as ParentNode;
    return { input, root };
  }

  afterEach(() => vi.unstubAllGlobals());

  it.each([
    'If yes, please state why',
    'Other (please state)',
    'Why are you leaving? Please state your reason',
    'Please also state why you want to join',
    'State a reason for leaving',
    'State the year you graduated',
    'State which languages you speak',
    'State which responsibilities you held in your state',
    'State (your reason for leaving)',
    'State where you heard about us',
    'State if you are willing to relocate',
    'State what you think about the state of the job market',
    'State what your state of mind is',
    'State what state of mind you are in',
    'Please state what you know about your region',
  ])('review regression: does not fill a state for the verb in "%s"', (label) => {
    const { input, root } = rootFor(label, { name: 'state' });
    expect(applyStandardFills(profile, root).filled).toBe(0);
    expect(input.value).toBe('');
    if (looksLikeQuestion(normalize(label))) {
      expect(findOpenQuestions(root).map((question) => question.label)).toEqual([normalize(label)]);
    }
  });

  it.each([
    'Please state what state you live in',
    'State what state of residence applies',
    'State which state you live in',
    'State which US state you live in',
    'State which U.S. state you live in',
    'State (your current location)',
    'State (home residence) *',
    'State what province you live in',
    'State what your state of residence is',
    'Please state your resident state',
    'State your primary state of residence',
    'State your preferred region',
    'State Why we ask: taxes',
  ])('review regression: fills a genuine location label "%s"', (label) => {
    const { input, root } = rootFor(label, { name: 'q_17' });
    expect(applyStandardFills(profile, root).filled).toBe(1);
    expect(input.value).toBe('Ohio');
  });

  it('fills a location prompt split across ordered aria-labelledby elements', () => {
    const { input, root } = rootFor('', { 'aria-labelledby': 'intro location' }, {
      intro: 'State which',
      location: 'state you live in',
    });
    expect(applyStandardFills(profile, root).filled).toBe(1);
    expect(input.value).toBe('Ohio');
  });

  it.each(['state of mind', 'state of health', 'state of the job market'])(
    'keeps a split written-answer prompt about %s open even with a state attribute', (subject) => {
      const { input, root } = rootFor('', { name: 'state', 'aria-labelledby': 'intro subject' }, {
        intro: 'Please state your',
        subject,
      });
      expect(applyStandardFills(profile, root).filled).toBe(0);
      expect(input.value).toBe('');
      expect(findOpenQuestions(root).map((q) => q.label)).toEqual(['please state your ' + subject]);
    },
  );

  it.each([
    ['State', 'Your current location'],
    ['State *', 'Your home residence'],
    ['Please state your', 'state of residence'],
  ])('fills the split location label "%s" + "%s"', (heading, detail) => {
    const { input, root } = rootFor('', { 'aria-labelledby': 'heading detail' }, { heading, detail });
    expect(applyStandardFills(profile, root).filled).toBe(1);
    expect(input.value).toBe('Ohio');
  });

  it('keeps a split instruction starting with a standalone "State" manual', () => {
    const { input, root } = rootFor('', { name: 'state', 'aria-labelledby': 'start rest' }, {
      start: 'State',
      rest: 'why you want this job',
    });
    expect(applyStandardFills(profile, root).filled).toBe(0);
    expect(input.value).toBe('');
    expect(findOpenQuestions(root).map((q) => q.label)).toEqual(['state why you want this job']);
  });

  it('still rejects conflicting instructions from independent visible labels', () => {
    const { input, root } = rootFor('State why you want this job', { 'aria-labelledby': 'location' }, {
      location: 'State of residence',
    });
    expect(applyStandardFills(profile, root).filled).toBe(0);
    expect(input.value).toBe('');
  });

  it('review regression: leaves a salary request to the salary rule', () => {
    const { input, root } = rootFor('Please state desired salary', { name: 'q_17' });
    expect(applyStandardFills(profile, root).filled).toBe(1);
    expect(input.value).toBe('100000');
  });

  it.each([
    'Which state or city are you willing to relocate to',
    'Which state or city are you willing to relocate to? *',
    'What state or city would you be willing to relocate to?',
    'State or city',
  ])('fills the state for the standalone location prompt "%s"', (label) => {
    const { input, root } = rootFor(label, { name: 'q_17' });
    expect(applyStandardFills(profile, root).filled).toBe(1);
    expect(input.value).toBe('Ohio');
  });

  it('retains the city fill when the relocation prompt also asks about travel', () => {
    const label = 'Which state or city are you willing to relocate to, and are you open to travel for this role?';
    const { input, root } = rootFor(label, { name: 'q_17' });
    expect(applyStandardFills(profile, root).filled).toBe(1);
    expect(input.value).toBe('Columbus');
  });

  it('keeps a visible city label ahead of an unrelated state-or-city attribute', () => {
    const { input, root } = rootFor('City', { name: 'state or city' });
    expect(applyStandardFills(profile, root).filled).toBe(1);
    expect(input.value).toBe('Columbus');
  });

  it('uses the state attribute for a generic subdivision label', () => {
    const { input, root } = rootFor('Geographic subdivision', { name: 'state' });
    expect(applyStandardFills(profile, root).filled).toBe(1);
    expect(input.value).toBe('Ohio');
  });

  it('handles long page-controlled state text without pathological backtracking', () => {
    const started = performance.now();
    for (const value of ['.'.repeat(40000), '1'.repeat(40000), '*'.repeat(40000),
      'state why '.repeat(10000)]) {
      expect(matchesStateField([], [value])).toBe(false);
    }
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('fills a state label even when its placeholder is a sentence', () => {
    const { input, root } = rootFor('State', { placeholder: 'Your selection' });
    expect(applyStandardFills(profile, root).filled).toBe(1);
    expect(input.value).toBe('Ohio');
    expect(findOpenQuestions(root)).toEqual([]);
  });

  it.each(['State The two-letter code', 'State if in US', 'State if you live in the US',
    'State, when applicable', 'Please state your home state',
    'Please state your current state of residence', 'State your US state',
    'State your home province'])(
    'still fills the location label "%s"',
    (label) => {
      const { input, root } = rootFor(label, { name: 'q_17' });
      expect(applyStandardFills(profile, root).filled).toBe(1);
      expect(input.value).toBe('Ohio');
    },
  );

  it.each([
    'Please state why you want to join us',
    'State your expected start date',
    'Briefly state your reason for leaving',
    'Please, state why you want to work in this region',
    'Please state why you want to leave your current state',
    'Briefly state the current state of your job search',
    'State clearly why you want to join us',
    'State in a few words why you left',
    'State, in your own words, why you want this job',
    'State: why do you want to join us?',
    'State, briefly, why you left',
    'State in one sentence why you want this job',
    'Please state the reason you are leaving',
    'State what interests you about us',
    'Could you state why you want to join us?',
    'In your own words, state why you left',
    '* Please state why you want to join',
  ])('leaves the verb prompt "%s" as an open question', (label) => {
    const { input, root } = rootFor(label, { name: 'state' });
    expect(applyStandardFills(profile, root).filled).toBe(0);
    expect(input.value).toBe('');
    expect(findOpenQuestions(root).map((question) => question.label)).toEqual([normalize(label)]);
  });

  it.each([
    ['Please state your city', 'Columbus'],
    ['State your first name', 'Ada'],
    ['State your full name', 'Ada Lovelace'],
    ['Please state your email address', 'ada@example.test'],
    ['State your phone number', '555-0100'],
    ['Please state your LinkedIn URL', 'linkedin.example/ada'],
    ['State your province', 'Ohio'],
    ['Please state your region', 'Ohio'],
    ['State if outside Canada', 'Ohio'],
    ['State if US resident', 'Ohio'],
    ['State if US', 'Ohio'],
    ['State if you are in the US', 'Ohio'],
    ['State, if not in the US write N/A', 'Ohio'],
    ['Which state, if any, are you licensed in?', 'Ohio'],
    ['Email (state if different)', 'ada@example.test'],
    ['Phone number (state if mobile or home)', '555-0100'],
    ['City (state if different from above)', 'Columbus'],
    ['State expected salary range please', '100000'],
  ])('fills the specific field "%s"', (label, expected) => {
    const { input, root } = rootFor(label, { name: 'q_17' });
    expect(applyStandardFills(profile, root).filled).toBe(1);
    expect(input.value).toBe(expected);
  });

  it('does not let a state name override an open-ended placeholder', () => {
    const { input, root } = rootFor('', { placeholder: 'Please state why you want to join', name: 'state' });
    expect(applyStandardFills(profile, root).filled).toBe(0);
    expect(input.value).toBe('');
  });

  it('does not fill a verb placeholder when another visible label exists', () => {
    const { input, root } = rootFor('Reason for leaving', { placeholder: 'Briefly state your reason', name: 'q_17' });
    expect(applyStandardFills(profile, root).filled).toBe(0);
    expect(input.value).toBe('');
  });

  it.each(['permanent', 'current', 'legal', 'primary'])(
    'fills an explicitly requested state of %s residence', (qualifier) => {
      const { input, root } = rootFor('Please state your state of ' + qualifier + ' residence', {
        name: 'state',
      });
      expect(applyStandardFills(profile, root).filled).toBe(1);
      expect(input.value).toBe('Ohio');
    },
  );

  it('uses the state-or-city placeholder when a wrapping label is just whitespace', () => {
    const { input, root } = rootFor('  \n\t ', {
      placeholder: 'Which state or city are you willing to relocate to? *',
    });
    expect(applyStandardFills(profile, root).filled).toBe(1);
    expect(input.value).toBe('Ohio');
  });

  it('still fills an explicitly requested state of residence', () => {
    const { input, root } = rootFor('Please state your state of residence', { name: 'state' });
    expect(applyStandardFills(profile, root).filled).toBe(1);
    expect(input.value).toBe('Ohio');
  });
});

describe('normalize — label text canonicalisation', () => {
  it('lowercases and otherwise leaves a whitespace-free string alone', () => {
    expect(normalize('FIRsTName')).toBe('firstname');
    expect(normalize('E-Mail')).toBe('e-mail');
    expect(normalize('firstname')).toBe('firstname');
  });

  it('collapses consecutive internal spaces to one', () => {
    expect(normalize('First   Name')).toBe('first name');
    expect(normalize('First     Na    me')).toBe('first na me');
  });

  it('trims leading and trailing whitespace', () => {
    expect(normalize('  First Name  ')).toBe('first name');
    expect(normalize('\t\n First Name \n\t')).toBe('first name');
  });

  it('treats tabs and newlines like spaces', () => {
    // Label text read off the DOM is indented markup, so the separator between
    // two words is usually "\n      " rather than a single space.
    expect(normalize('First\tName')).toBe('first name');
    expect(normalize('First\n      Name')).toBe('first name');
    expect(normalize('First \t\n\n  Name')).toBe('first name');
  });

  it('collapses a non-breaking space like ordinary whitespace', () => {
    // The case that makes this function worth pinning: Workday & co. emit
    // &nbsp; inside label text. JS \s matches U+00A0, so rewriting the regex
    // to / +/g or to split(' ') would silently stop matching those labels.
    expect(normalize('First\u00A0Name')).toBe('first name');
    expect(normalize('\u00A0First Name\u00A0')).toBe('first name');
  });

  it('returns an empty string for empty and whitespace-only input', () => {
    expect(normalize('')).toBe('');
    expect(normalize(' ')).toBe('');
    expect(normalize('\n')).toBe('');
    expect(normalize('   \t\n  ')).toBe('');
  });

  it('is idempotent', () => {
    const label = '  First \n  Name ';
    expect(normalize(normalize(label))).toBe(normalize(label));
  });

  it('treats a zero-width space as a word separator', () => {
    // JS \s does not match U+200B, so it needs explicit handling (#176).
    // Collapsing to a space rather than deleting is deliberate — see the
    // boundary-preservation test below.
    expect(normalize('First​Name')).toBe('first name');
    expect(normalize('​First Name​')).toBe('first name');
  });

  it('treats the other zero-width characters as separators too', () => {
    // ZWNJ, ZWJ, word joiner and the BOM / zero-width no-break space are all
    // invisible and all unmatched by \s, so they fail identically to U+200B.
    expect(normalize('First‌Name')).toBe('first name');
    expect(normalize('First‍Name')).toBe('first name');
    expect(normalize('First⁠Name')).toBe('first name');
    expect(normalize('First﻿Name')).toBe('first name');
  });

  it('collapses a zero-width run mixed with ordinary whitespace to one space', () => {
    expect(normalize('First​ ​\tName')).toBe('first name');
  });

  it('keeps the word boundary that the fill rules match on', () => {
    // This is *why* zero-width chars collapse to a space instead of being
    // removed. Deleting them yields "emailaddress", which /\be-?mail\b/ cannot
    // match, so the field would silently never autofill — and the same breaks
    // every single-word rule (city, github, phone...). Guards that choice.
    expect(normalize('Email​Address')).toBe('email address');
    expect(/\be-?mail\b/.test(normalize('Email​Address'))).toBe(true);
    expect(/\bcity\b/.test(normalize('City​Field'))).toBe(true);
    expect(/\bgithub\b/.test(normalize('GitHub​URL'))).toBe(true);
  });

});

describe('RULES — what a label resolves to', () => {
  // getLabelText joins the <label> text with the field's aria-label,
  // placeholder, name and id, then normalizes. So the string a rule is tested
  // against is almost never the bare label — which is exactly what the old
  // `^name$` (anchored at both ends) could not cope with.
  //
  // These drive the REAL RULES table rather than a copy of a regex, so a change
  // to shared.ts actually breaks them. Identifying the winning rule by the value
  // it produces also pins precedence: RULES is first-match-wins and ordered
  // most-specific-first.
  const P: Profile = {
    ...DEFAULT_PROFILE,
    personal: { ...DEFAULT_PROFILE.personal, firstName: 'Ada', lastName: 'Lovelace' },
  };
  const valueFor = (raw: string): string | undefined =>
    RULES.find((r) => r.test.test(normalize(raw)))?.value(P);

  it('resolves a single Name field once the id and name attrs are appended', () => {
    // Ashby: <label for="_systemfield_name">Name</label> — confirmed on a live
    // posting, where this was the only field that failed to autofill.
    expect(valueFor('Name _systemfield_name')).toBe('Ada Lovelace');
    // The far more common shape: <label>Name</label> + name="name" + id="name".
    expect(valueFor('Name name name')).toBe('Ada Lovelace');
    expect(valueFor('Name Your full name')).toBe('Ada Lovelace');
  });

  it('still resolves a bare label and an explicit "Full Name"', () => {
    expect(valueFor('Name')).toBe('Ada Lovelace');
    expect(valueFor('Full Name full_name')).toBe('Ada Lovelace');
  });

  it('lets the more specific first/last rules win over the full-name rule', () => {
    expect(valueFor('First Name first_name')).toBe('Ada');
    expect(valueFor('Last Name last_name')).toBe('Lovelace');
  });

  it('does not give the applicant name to fields that merely start with "name"', () => {
    // These ask for someone/something else's name, not the applicant's.
    for (const label of [
      'Name of School school_name',
      'Name of Current Employer',
      'Name of Reference',
      'Name Prefix',
      'Name Suffix',
    ]) {
      expect(valueFor(label)).not.toBe('Ada Lovelace');
    }
  });

  it('does not match when "name" is not the leading word, nor a plural', () => {
    expect(valueFor('Names')).toBeUndefined();
    // "Company Name" belongs to the employer rule further down RULES.
    expect(valueFor('Company Name')).not.toBe('Ada Lovelace');
  });
});

describe('looksLikeQuestion — which text inputs earn an AI-answer button', () => {
  // Only <input> is filtered by this; a <textarea> is an essay box by
  // definition. The point is to light up real questions without putting a
  // button beside every short data field on the form.
  const asks = (label: string) => looksLikeQuestion(normalize(label));

  it('accepts anything phrased as a question', () => {
    // Verified live on an Ashby posting — this is the field that had no button.
    expect(asks('What piece of physical technology invented in the last 500 years do you most admire?')).toBe(true);
    expect(asks('How did you hear about us?')).toBe(true);
    expect(asks('Why us?')).toBe(true);
  });

  it('accepts an unpunctuated prompt that is long enough to be an essay', () => {
    expect(asks('Tell us about yourself')).toBe(true);
    expect(asks('Describe a project you are proud of')).toBe(true);
  });

  it('rejects the short data fields that would just be clutter', () => {
    expect(asks('Pronouns')).toBe(false);
    expect(asks('Referral code')).toBe(false);
    expect(asks('Preferred name')).toBe(false);
    expect(asks('Start date')).toBe(false);
  });

  it('is not fooled by the padding getLabelText would add', () => {
    // getLabelText appends id/name/placeholder, so "Pronouns" becomes
    // "pronouns pronouns type here" — 5 words, which would sail past the
    // word-count gate. This is why the caller must pass getQuestionText().
    expect(asks('Pronouns')).toBe(false);
    expect(looksLikeQuestion(normalize('pronouns pronouns type here'))).toBe(true);
  });

  it('treats an empty label as not a question', () => {
    expect(asks('')).toBe(false);
    expect(asks('   ')).toBe(false);
  });
});

describe('needsReplaceConfirm — guarding the applicant\'s own text', () => {
  it('generates straight away when the field is empty', () => {
    expect(needsReplaceConfirm('', false)).toBe(false);
    expect(needsReplaceConfirm('   \n\t ', false)).toBe(false);
  });

  it('asks first when the field already holds something', () => {
    // fillInput() writes through the native value setter, so a replaced draft
    // is not recoverable via the browser's undo stack. The second click is the
    // only chance to notice.
    expect(needsReplaceConfirm('My own draft answer', false)).toBe(true);
    expect(needsReplaceConfirm('a', false)).toBe(true);
  });

  it('does not ask twice — an armed button proceeds on the confirming click', () => {
    // Otherwise the button could never regenerate at all.
    expect(needsReplaceConfirm('My own draft answer', true)).toBe(false);
  });
});

describe('RULES — question prose must not be mistaken for a data field', () => {
  // The employer/title rules read the applicant's CURRENT job. Inside a question
  // their keywords mean the opposite — the job being applied FOR — so matching
  // there suppressed the AI-answer button and typed the wrong value into an
  // essay box. Reported live on a BambooHR form.
  const P: Profile = {
    ...DEFAULT_PROFILE,
    personal: {
      ...DEFAULT_PROFILE.personal,
      city: 'Austin',
      country: 'USA',
      portfolio: 'jane.dev',
    },
    workHistory: [
      { company: 'Acme', title: 'Data Analyst', startDate: '2024', endDate: '', description: '' },
    ],
    preferences: { ...DEFAULT_PROFILE.preferences, salaryExpectation: '$140,000' },
  };
  const valueFor = (raw: string): string | undefined =>
    RULES.find((r) => r.test.test(normalize(raw)))?.value(P);

  it('leaves "why are you interested in this position?" to the AI', () => {
    expect(valueFor('Why are you interested in this position?')).toBeUndefined();
    expect(valueFor('Why are you interested in the position?')).toBeUndefined();
    expect(valueFor('Why this position?')).toBeUndefined();
    expect(valueFor('Why do you want this role?')).toBeUndefined();
    expect(valueFor('How did you hear about this position?')).toBeUndefined();
  });

  it('leaves "why do you want to work at our company?" to the AI', () => {
    expect(valueFor('Why do you want to work at our company?')).toBeUndefined();
    expect(valueFor('Why our company?')).toBeUndefined();
  });

  it('is not fooled by "current" sitting between the determiner and the keyword', () => {
    // Caught in review: a trailing lookbehind only inspects the text right
    // before wherever the match attempt starts, and the regex engine retries
    // starting AFTER "current" — so "this current position" matched with
    // "current " as the immediate prefix instead of "this ", slipping past a
    // lookbehind that only knew to reject "this ". Same failure for company.
    expect(valueFor('Why are you interested in this current position?')).toBeUndefined();
    expect(valueFor('Tell us why you want this current role?')).toBeUndefined();
    expect(valueFor('What are you looking for in our current company?')).toBeUndefined();
  });

  it('still autofills genuine current-employer and current-title fields', () => {
    expect(valueFor('Current Title')).toBe('Data Analyst');
    expect(valueFor('Job Title')).toBe('Data Analyst');
    expect(valueFor('Position')).toBe('Data Analyst');
    expect(valueFor('Current Role')).toBe('Data Analyst');
    expect(valueFor('Current Company')).toBe('Acme');
    expect(valueFor('Employer name')).toBe('Acme');
  });

  it('still autofills a data field that happens to be phrased as a question', () => {
    // The guard keys off the determiner, not the question mark, so this keeps
    // working — a blunter "questions never autofill" rule would have broken it.
    expect(valueFor('What is your current job title?')).toBe('Data Analyst');
  });

  // #231 — the same referent-flip bug, found live in four more rules. Each has
  // its own trigger word rather than reusing the company/title regex verbatim:
  // these rules don't share a "current X" framing, so the sentences that trip
  // them don't share one determiner pattern either.

  it('leaves a travel/opinion question about a city or country to the AI', () => {
    expect(valueFor('Which city are you most excited to explore?')).toBeUndefined();
    expect(valueFor('What city is our office located in?')).toBeUndefined();
    expect(valueFor('What is your favorite country to visit and why?')).toBeUndefined();
  });

  it('still autofills a genuine city or country field', () => {
    expect(valueFor('City')).toBe('Austin');
    expect(valueFor('Home City')).toBe('Austin');
    expect(valueFor('Current City')).toBe('Austin');
    // A real screening question, not a travel wish — no "explore/visit/travel"
    // and no reference to the employer's own office.
    expect(valueFor('What city do you currently reside in?')).toBe('Austin');
    // Pins the proximity window itself: a plausible compound label pairs a
    // relocation question with an UNRELATED travel question far enough away
    // that "travel" must not disqualify "city" — an unbounded exclusion would
    // wrongly swallow this.
    expect(
      valueFor(
        'Which state or city are you willing to relocate to, and are you open to travel for this role?',
      ),
    ).toBe('Austin');
    expect(valueFor('Country')).toBe('USA');
    expect(valueFor('Country of Residence')).toBe('USA');
    expect(valueFor('What is your country?')).toBe('USA');
  });

  it('leaves "describe a website you admire" to the AI', () => {
    // The indefinite article alone isn't the signal — "Do you have a website?"
    // below is phrased identically and must still fill — the opinion verb is.
    expect(valueFor('Describe a website or app you admire and why.')).toBeUndefined();
    expect(valueFor('What website inspires you the most?')).toBeUndefined();
  });

  it('still autofills a genuine portfolio/website field', () => {
    expect(valueFor('Portfolio URL')).toBe('jane.dev');
    expect(valueFor('Website')).toBe('jane.dev');
    expect(valueFor('Personal Site')).toBe('jane.dev');
    expect(valueFor('Link to your portfolio')).toBe('jane.dev');
    expect(valueFor('Do you have a website? If so, please share.')).toBe('jane.dev');
    expect(valueFor('Do you have a personal website?')).toBe('jane.dev');
    // Pins the exclusion to the specific preference phrase "like most", not
    // bare "like" — this is a request, not an opinion about someone else's site.
    expect(valueFor('What website would you like to link for your application?')).toBe(
      'jane.dev',
    );
  });

  it('leaves the "if pay wasn\'t a factor" hypothetical to the AI', () => {
    expect(valueFor("If pay wasn't a factor, what would you do?")).toBeUndefined();
    expect(valueFor("If salary weren't a consideration, what would you do?")).toBeUndefined();
  });

  it('still autofills a genuine salary field', () => {
    expect(valueFor('Salary Expectation')).toBe('$140,000');
    expect(valueFor('Desired Salary')).toBe('$140,000');
    expect(valueFor('What is your expected salary?')).toBe('$140,000');
    // "if" appears, but not as the label's opening clause — the leading-
    // conditional guard must not over-fire on every sentence containing "if".
    expect(valueFor('What is your expected salary if hired?')).toBe('$140,000');
  });
});

describe('isComboboxLike — dropdowns are never autofilled or given an AI-answer button', () => {
  // Reported live: "Have you previously worked at NISC…?" and "How did you hear
  // about this job?" are dropdowns, but the widget renders a real
  // <input type="text">, so the question-shaped label let it through and the
  // button landed on top of the control. An AI sentence is never a valid answer
  // to a fixed option list.
  const plain = { role: null, attributeNames: ['type', 'name', 'id'], hasComboboxAncestor: false };

  it('leaves a genuine free-text input alone', () => {
    expect(isComboboxLike(plain)).toBe(false);
    expect(isComboboxLike({ ...plain, attributeNames: ['type', 'placeholder', 'required'] })).toBe(false);
  });

  it('detects the ARIA combobox role on the input itself', () => {
    expect(isComboboxLike({ ...plain, role: 'combobox' })).toBe(true);
    expect(isComboboxLike({ ...plain, role: 'listbox' })).toBe(true);
  });

  it('detects the ARIA combobox attributes', () => {
    for (const attr of ['aria-haspopup', 'aria-autocomplete', 'aria-expanded', 'aria-controls']) {
      expect(isComboboxLike({ ...plain, attributeNames: ['type', attr] })).toBe(true);
    }
  });

  it('does NOT treat aria-owns or aria-activedescendant as a marker by themselves', () => {
    // Either can sit on a genuinely free-text field for an unrelated reason
    // (spellcheck or mention-autocomplete suggestions layered on top of normal
    // typing) — only referencesListboxRole (DOM-dependent, checks what the id
    // actually resolves to) may treat these as evidence of a real dropdown.
    expect(isComboboxLike({ ...plain, attributeNames: ['type', 'aria-owns'] })).toBe(false);
    expect(isComboboxLike({ ...plain, attributeNames: ['type', 'aria-activedescendant'] })).toBe(false);
  });

  it('detects a native <datalist> pairing', () => {
    expect(isComboboxLike({ ...plain, attributeNames: ['type', 'list'] })).toBe(true);
  });

  it('detects widgets that put the role on a wrapper instead of the input', () => {
    expect(isComboboxLike({ ...plain, hasComboboxAncestor: true })).toBe(true);
  });

  it('is case-insensitive about attribute names', () => {
    expect(isComboboxLike({ ...plain, attributeNames: ['ARIA-EXPANDED'] })).toBe(true);
  });
});

describe('RULES — the remaining field rules, against realistic concatenated labels', () => {
  // getLabelText concatenates the visible label with the field's aria-label,
  // placeholder, name and id. So the realistic input is never the bare word —
  // "Email" isn't what a rule sees, "email email_address candidate[email]" is.
  // That distinction is exactly what hid #220 for so long, so every label here
  // is written in the concatenated shape a real form produces.
  const P: Profile = {
    ...DEFAULT_PROFILE,
    personal: {
      ...DEFAULT_PROFILE.personal,
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'ada@example.com',
      phone: '555-0100',
      linkedin: 'linkedin.com/in/ada',
      github: 'github.com/ada',
      portfolio: 'ada.dev',
      city: 'Granville',
      state: 'Ohio',
      country: 'USA',
    },
    preferences: {
      ...DEFAULT_PROFILE.preferences,
      salaryExpectation: '100000',
      workAuthorization: 'Yes',
      requiresSponsorship: 'No',
    },
    workHistory: [
      { company: 'Acme', title: 'Data Analyst', startDate: '2024', endDate: '', description: '' },
    ],
  };
  const ruleFor = (raw: string) => RULES.find((r) => r.test.test(normalize(raw)));
  const valueFor = (raw: string): string | undefined => ruleFor(raw)?.value(P);

  it('resolves the contact-detail rules', () => {
    expect(valueFor('Email email_address candidate[email]')).toBe('ada@example.com');
    expect(valueFor('Phone Number phone candidate[phone]')).toBe('555-0100');
    expect(valueFor('LinkedIn Profile linkedin_url')).toBe('linkedin.com/in/ada');
    expect(valueFor('GitHub github_url')).toBe('github.com/ada');
  });

  it('resolves "Your Personal Website" to the portfolio', () => {
    // Live-verified working on an Ashby posting, so this is a regression anchor
    // rather than a guess about intended behaviour.
    expect(valueFor('Your Personal Website website_url')).toBe('ada.dev');
    expect(valueFor('Portfolio portfolio')).toBe('ada.dev');
  });

  it.each([
    'How did you hear about us? LinkedIn, Indeed, referral, other',
    'Where did you find this posting? (e.g. LinkedIn, company website)',
    'How did you learn about this role? e.g. LinkedIn',
    'How did you hear about us? company website',
    'How did you hear about us? GitHub',
    'How did you find out about our opening? e.g. portfolio',
    'How did you hear about Acme? (e.g. LinkedIn)',
    'How did you learn about Acme? (e.g. GitHub)',
    'Where did you find Acme’s posting? (e.g. company website)',
    // #468: adverb / alternate-verb / referral-source variants of the same ask
    'how did you first hear about us? (e.g. linkedin)',
    'how did you originally hear about this role? e.g. github',
    'where did you see this job posted? linkedin, indeed',
    'how did you come across this role? e.g. linkedin',
    'how did you discover us? (e.g. company website)',
    'referral source (e.g. linkedin, company website)',
    'how were you referred to us? linkedin',
  ])('leaves the referral question "%s" unfilled by profile rules', (label) => {
    expect(valueFor(label)).toBeUndefined();
  });

  it.each([
    ['LinkedIn', 'linkedin.com/in/ada'],
    ['LinkedIn profile URL', 'linkedin.com/in/ada'],
    ['LinkedIn URL', 'linkedin.com/in/ada'],
    ['GitHub profile', 'github.com/ada'],
    ['Website', 'ada.dev'],
    ['Portfolio', 'ada.dev'],
    ['Do you have a website?', 'ada.dev'],
    ['Where can we find the URL for your GitHub profile?', 'github.com/ada'],
    ['Current Company', 'Acme'],
    // Adjacent phrasing that mentions "see" / a site name but asks for a profile
    ['LinkedIn profile (so we can see your experience)', 'linkedin.com/in/ada'],
    ["Where can we see your portfolio?", 'ada.dev'],
    ["GitHub (we'd love to see your projects)", 'github.com/ada'],
  ])('still fills the standard profile field "%s"', (label, expected) => {
    expect(valueFor(label)).toBe(expected);
  });

  it('resolves the location rules', () => {
    expect(valueFor('City city candidate[city]')).toBe('Granville');
    expect(valueFor('State state candidate[state]')).toBe('Ohio');
    expect(valueFor('Country country')).toBe('USA');
  });

  it.each([
    'Please state why you want to join us',
    'State your expected start date',
    'Briefly state your reason for leaving',
    'Clearly state whether you can relocate',
    'State if you can travel',
    'State if willing to relocate',
    'State briefly why you left',
    'State when you can start',
    'State reasons for leaving',
    'State notice period',
    'State below why you want to join',
    'Please state reason for leaving',
    'Briefly state reason for leaving',
    'Clearly state reason for leaving',
    'State your answer in one sentence',
  ])('does not fill a location for the verb in "%s"', (label) => {
    expect(matchesStateField([label], [])).toBe(false);
  });

  it.each([
    'Please state why you want to join us',
    'State your expected start date',
    'Briefly state your reason for leaving',
    'State what interests you about us',
  ])('does not match the state rule in the public rule table for "%s"', (label) => {
    expect(valueFor(label)).toBeUndefined();
  });

  it.each([
    'State',
    'State / Province',
    'State of residence',
    'Please state your state of residence',
    'What state do you live in?',
    'State if applicable q_17',
    'State if in US',
    'State if you live in the US',
    'State The two-letter code',
    'Home state if in US q_17',
    'Home state if you live in the US q_17',
    'Province',
    'Region',
    'State state candidate[state]',
  ])('still fills a location for "%s"', (label) => {
    expect(valueFor(label)).toBe('Ohio');
  });

  it('keeps visible state labels separate from placeholder and identifier text', () => {
    expect(matchesStateField(['State'], ['Your selection', 'applicant_state'])).toBe(true);
    expect(matchesStateField(['State'], ['If you live outside the US, leave blank', 'q_17'])).toBe(true);
    expect(matchesStateField(['State'], ['Your answer', 'q_17'])).toBe(true);
    expect(matchesStateField(['State your answer in one sentence'], ['applicant_state'])).toBe(false);
    expect(matchesStateField(['Please state why you want to join'], ['state'])).toBe(false);
    expect(matchesStateField([], ['state'])).toBe(true);
  });

  it('still fills the city when state is used as a verb', () => {
    expect(valueFor('Please state your city')).toBe('Granville');
  });

  it('prefers state for a state-or-city label while retaining city-first for the reverse order', () => {
    expect(valueFor('Which state or city are you willing to relocate to')).toBe('Ohio');
    expect(valueFor('Which city or state are you willing to relocate to')).toBe('Granville');
  });

  it('resolves salary and the current-job rules', () => {
    expect(valueFor('Salary Expectation salary')).toBe('100000');
    expect(valueFor('Job Title job_title')).toBe('Data Analyst');
    expect(valueFor('Current Employer employer_name')).toBe('Acme');
  });

  it('gives "Company Name" to the employer rule, not the applicant-name rule', () => {
    // Both rules contain the word "name"; the full-name rule is earlier in the
    // table, so this pins that it correctly declines rather than winning.
    expect(valueFor('Company Name company_name')).toBe('Acme');
    expect(valueFor('Company Name company_name')).not.toBe('Ada Lovelace');
  });

  it('no rule opts a dropdown into autofill', () => {
    // "Fill this page" never touches a <select> (see applyStandardFills, which
    // does not even query one). Rules used to carry a `selectOk` flag that let
    // four of them — state, country, work authorization, sponsorship — fill a
    // dropdown; that escape hatch is gone. A rule may only carry `test` and
    // `value`, so no rule can grow a silent replacement for it.
    for (const rule of RULES) {
      expect(Object.keys(rule).sort()).toEqual(['test', 'value']);
    }
  });

  it('does not let a rule claim a label that merely shares one of its words', () => {
    expect(valueFor('Name of Current Employer')).not.toBe('Ada Lovelace');
    expect(valueFor('Preferred Name preferred_name')).not.toBe('Ada Lovelace');
    // "Emergency contact" is not an email/phone field for the applicant.
    expect(valueFor('Emergency Contact Name')).not.toBe('Ada Lovelace');
  });

  it('resolves realistic work-authorization and sponsorship labels', () => {
    expect(valueFor('Work Authorization work_authorization')).toBe('Yes');
    expect(valueFor('US work authorization required')).toBe('Yes');
    expect(valueFor('Are you legally authorized to work in the United States?')).toBe('Yes');

    expect(valueFor('Will you now or in the future require visa sponsorship?')).toBe('No');
    expect(valueFor('Do you require sponsorship?')).toBe('No');
    expect(valueFor('Visa sponsorship required?')).toBe('No');
    expect(valueFor('Sponsorship sponsorship')).toBe('No');
  });

  it('keeps the work-eligibility stems bounded to complete words', () => {
    expect(valueFor('Who sponsored your last visa?')).toBeUndefined();
    expect(valueFor('Sponsorial essay')).toBeUndefined();
    expect(valueFor('Authorizationism')).toBeUndefined();
  });

  // Issue #452: "mobile app/development" is a software question, and
  // "Telephone" is a phone field the `\btel\b` stem never reached.
  it('fills Telephone and leaves mobile-software questions alone (#452)', () => {
    expect(valueFor('Mobile app experience: describe a mobile project you shipped')).toBeUndefined();
    expect(valueFor('Mobile development experience (years)')).toBeUndefined();
    expect(valueFor('Which mobile platforms have you shipped to?')).toBeUndefined();
    expect(valueFor('Link to a mobile app you built')).toBeUndefined();
    // getLabelText appends name/id/placeholder. A software question named
    // "mobile" therefore ends in a bare mobile token, which must not fill.
    expect(valueFor('Mobile development experience (years) mobile')).toBeUndefined();
    expect(valueFor('Which mobile platforms have you shipped to? mobile')).toBeUndefined();
    expect(valueFor('Link to a mobile app you built mobile')).toBeUndefined();

    expect(valueFor('Mobile')).toBe('555-0100');
    expect(valueFor('Mobile phone')).toBe('555-0100');
    expect(valueFor('Mobile number')).toBe('555-0100');
    expect(valueFor('Phone number candidate[phone]')).toBe('555-0100');
    expect(valueFor('Tel')).toBe('555-0100');
    expect(valueFor('Telephone')).toBe('555-0100');
    expect(valueFor('Telephone Number')).toBe('555-0100');
    expect(valueFor('Mobile number mobile')).toBe('555-0100');
    expect(valueFor('Mobile mobile')).toBe('555-0100');
    expect(valueFor('Telephone mobile')).toBe('555-0100');
  });
});
